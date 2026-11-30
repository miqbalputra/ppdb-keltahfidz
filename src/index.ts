import { randomBytes } from "node:crypto";
import { chmod, mkdir } from "node:fs/promises";
import { join, resolve } from "node:path";
import { Elysia, t } from "elysia";
import { and, count, desc, eq, gte, isNotNull, isNull, lt, sql } from "drizzle-orm";
import { migrate } from "drizzle-orm/mysql2/migrator";
import {
  ADMIN_PASSWORD_CONFIGURED,
  APP_SECRET_CONFIGURED,
  assertProductionSecurityConfig,
  COOKIE_SECURE,
  DATA_DIR,
  HOST,
  MAX_BROCHURE_BYTES,
  MAX_BROCHURE_REQUEST_BYTES,
  MAX_PAYMENT_PROOF_BYTES,
  MAX_REQUEST_BYTES,
  MAX_UPLOAD_REQUEST_BYTES,
  N8N_WEBHOOK_URL,
  N8N_PAYMENT_WEBHOOK_URL,
  NODE_ENV,
  PORT,
  TURNSTILE_ENABLED,
  TURNSTILE_SECRET_KEY,
  TURNSTILE_SITE_KEY,
} from "./config";
import { db, closeDatabase } from "./db";
import { calonSantriWaitinglist } from "./db/schema";
import {
  allowedRate,
  clientIp,
  csrfMatches,
  originIsSame,
  readSessionCookie,
  sessionCookie,
  type AdminSession,
} from "./lib/auth";
import { getStaffSession, authenticateStaff, revokeSession, seedStaffAdmin, type StaffSession } from "./lib/staff-auth";
import { adminManagementRoutes, authorizeStaffRequest } from "./lib/admin-routes";
import { acceptManualPaymentApproval, acceptOcrPaymentVerification, queuePaymentProofCheck } from "./lib/payment-verification";
import { recordPaymentReceiptEvent } from "./lib/payment-receipt-logs";
import { ServiceError } from "./lib/admin-common";
import { createParticipant, readProof, changeLifecycle, validVersion } from "./lib/participants";
import { getRegions } from "./lib/regions";
import {
  decryptSensitiveRecord,
} from "./lib/encryption";
import { buildWaitinglistReport } from "./lib/waitinglist-report";
import { generateReportXlsx, generateReportPdf } from "./lib/report-export";
import { brochureStatus, deleteBrochure, detectBrochureMime, readBrochure, saveBrochure, validateBrochure } from "./lib/brochure";
import { BROCHURE_DOWNLOAD_COUNT_KEY, BROCHURE_VIEW_COUNT_KEY, getBrochureCount, recordBrochureCount } from "./lib/brochure-metrics";
import {
  generateParticipantPdf,
  generateParticipantXlsx,
  generateParticipantsXlsx,
  generateParticipantsPdf,
  generatePaymentsXlsx,
  type ParticipantExportRecord,
} from "./lib/participant-export";
import {
  hasWaitinglistFilters,
  describeFilters,
  sortWaitinglist,
  matchesEncryptedWaitinglist,
  registrationCreatedAtBounds,
  validateWaitinglistFilterQuery,
  type WaitinglistFilterQuery,
} from "./lib/waitinglist-filters";
import { getSettingUpdatedAt, getSystemSettings, saveSystemSettings, seedSystemSettings } from "./lib/settings";
import { encryptLegacyWaitinglistRows } from "./lib/security-migration";
import {
  csvSafe,
  eligibleBirthdate,
  registrationStatus,
  validateSettings,
  validateWaitinglist,
  type RegistrationPath,
  type SystemSettings,
  type WaitinglistRecordInput,
} from "./lib/validation";

const PUBLIC_DIR = resolve(import.meta.dir, "../public");
const PAYMENT_PROOF_DIR = resolve(DATA_DIR, "payment-proofs");
const SESSION_HOURS = 4;

const waitinglistBody = t.Object({
  nama_ortu: t.String({ minLength: 1, maxLength: 120 }),
  status_ortu: t.Union([t.Literal("bapak"), t.Literal("ibu")]),
  askar_anggota: t.Optional(t.Union([t.Literal("bapak"), t.Literal("ibu"), t.Literal("keduanya")])),
  askar_divisi_bapak: t.Optional(t.String({ maxLength: 120 })),
  askar_divisi_ibu: t.Optional(t.String({ maxLength: 120 })),
  nama_anak: t.String({ minLength: 1, maxLength: 120 }),
  jenis_kelamin: t.Union([t.Literal("putra"), t.Literal("putri")]),
  sekolah_asal: t.Optional(t.String({ maxLength: 120 })),
  tanggal_lahir_anak: t.String({ minLength: 10, maxLength: 10 }),
  provinsi_id: t.String({ minLength: 1, maxLength: 20 }),
  provinsi_nama: t.String({ minLength: 1, maxLength: 120 }),
  kabupaten_id: t.String({ minLength: 1, maxLength: 20 }),
  kabupaten_nama: t.String({ minLength: 1, maxLength: 120 }),
  kecamatan_id: t.String({ minLength: 1, maxLength: 20 }),
  kecamatan_nama: t.String({ minLength: 1, maxLength: 120 }),
  desa_id: t.String({ minLength: 1, maxLength: 20 }),
  desa_nama: t.String({ minLength: 1, maxLength: 120 }),
  no_hp_wa: t.String({ minLength: 1, maxLength: 64 }),
  email: t.String({ minLength: 3, maxLength: 254 }),
  konfirmasi_data: t.Union([t.Boolean(), t.Literal("true")]),
  konfirmasi_bukti_transfer: t.Union([t.Boolean(), t.Literal("true")]),
  konfirmasi_ketentuan_biaya: t.Union([t.Boolean(), t.Literal("true")]),
  bukti_transfer: t.File({ maxSize: MAX_PAYMENT_PROOF_BYTES }),
  website: t.Optional(t.String({ maxLength: 255 })),
  turnstile_token: t.Optional(t.String({ maxLength: 4096 })),
});

const brochureUploadBody = t.Object({ brochure: t.File({ maxSize: MAX_BROCHURE_BYTES }) });

const adminSettingsBody = t.Object({
  cutoffDate: t.String({ minLength: 10, maxLength: 10 }),
  minAgeYears: t.Integer({ minimum: 0, maximum: 18 }),
  minAgeMonths: t.Integer({ minimum: 0, maximum: 11 }),
  whatsappGroupUrl: t.String({ maxLength: 500 }),
  openingCountdownEnabled: t.Boolean(),
  openingDateTime: t.String({ maxLength: 16 }),
  askarOpeningDateTime: t.Optional(t.String({ maxLength: 16 })),
  registrationClosed: t.Optional(t.Boolean()),
  closingDateTime: t.Optional(t.String({ maxLength: 16 })),
  askarRegistrationClosed: t.Optional(t.Boolean()),
  askarClosingDateTime: t.Optional(t.String({ maxLength: 16 })),
});

function waitinglistFilterProperties() {
  const date = () => t.Optional(t.String({
    minLength: 10,
    maxLength: 10,
    pattern: "^\\d{4}-\\d{2}-\\d{2}$",
  }));
  return {
    payment_status: t.Optional(t.Union([t.Literal("all"), t.Literal("pending"), t.Literal("verified"), t.Literal("needs_correction")])),
    payment_reviewer: t.Optional(t.String({ maxLength: 120 })),
    tanggal_bayar_mulai: date(), tanggal_bayar_sampai: date(),
    q: t.Optional(t.String({ maxLength: 120 })),
    view: t.Optional(t.Union([t.Literal('active'), t.Literal('archived'), t.Literal('all')])),
    jalur_pendaftaran: t.Optional(t.Union([t.Literal('all'), t.Literal('umum'), t.Literal('askar')])),
    sort: t.Optional(t.Union([t.Literal('newest'), t.Literal('oldest'), t.Literal('name'), t.Literal('age')])),
    page_size: t.Optional(t.Union([t.Literal('25'), t.Literal('50'), t.Literal('100')])),
    trend: t.Optional(t.Union([t.Literal('auto'), t.Literal('daily'), t.Literal('weekly'), t.Literal('monthly')])),
    provinsi: t.Optional(t.String({ maxLength: 120 })),
    kabupaten: t.Optional(t.String({ maxLength: 120 })),
    sekolah: t.Optional(t.String({ maxLength: 120 })),
    missing: t.Optional(t.Union(['all', 'any', 'gender', 'school', 'proof', 'consent'].map(value => t.Literal(value)))),
    age_group: t.Optional(t.Union(['all', 'under6', '6to7', '7to8', '8plus', 'unknown'].map(value => t.Literal(value)))),
    status: t.Optional(t.Union([t.Literal("all"), t.Literal("eligible"), t.Literal("not_eligible")])),
    kecamatan: t.Optional(t.String({ maxLength: 120 })),
    jenis_kelamin: t.Optional(t.Union([t.Literal("all"), t.Literal("putra"), t.Literal("putri")])),
    tanggal_daftar_mulai: date(),
    tanggal_daftar_sampai: date(),
    tanggal_lahir_mulai: date(),
    tanggal_lahir_sampai: date(),
  };
}

function lifecycleCondition(query: WaitinglistFilterQuery) {
  if (query.view === 'all') return sql`1 = 1`;
  return query.view === 'archived' ? isNotNull(calonSantriWaitinglist.deleted_at) : isNull(calonSantriWaitinglist.deleted_at);
}

async function adminDataset(query: WaitinglistFilterQuery) {
  const bounds = registrationCreatedAtBounds(query);
  const conditions = [lifecycleCondition(query)];
  if (query.jalur_pendaftaran && query.jalur_pendaftaran !== 'all') conditions.push(eq(calonSantriWaitinglist.jalur_pendaftaran, query.jalur_pendaftaran));
  if (query.payment_status && query.payment_status !== 'all') conditions.push(eq(calonSantriWaitinglist.payment_status, query.payment_status));
  if (query.payment_reviewer) conditions.push(eq(calonSantriWaitinglist.payment_reviewer, query.payment_reviewer));
  if (query.tanggal_bayar_mulai) conditions.push(gte(calonSantriWaitinglist.payment_date, query.tanggal_bayar_mulai));
  if (query.tanggal_bayar_sampai) conditions.push(sql`${calonSantriWaitinglist.payment_date} <= ${query.tanggal_bayar_sampai}`);
  if (bounds.startInclusive) conditions.push(gte(calonSantriWaitinglist.created_at, bounds.startInclusive));
  if (bounds.endExclusive) conditions.push(lt(calonSantriWaitinglist.created_at, bounds.endExclusive));
  const rows = await db.select().from(calonSantriWaitinglist).where(and(...conditions));
  return sortWaitinglist(rows.filter(row => matchesEncryptedWaitinglist(row, query)), query.sort);
}

function participantListDto(row: typeof calonSantriWaitinglist.$inferSelect) {
  const participant = decryptSensitiveRecord(row);
  return {
    id: participant.id,
    nama_anak: participant.nama_anak,
    nama_ortu: participant.nama_ortu,
    status_ortu: participant.status_ortu,
    jalur_pendaftaran: participant.jalur_pendaftaran || "umum",
    jenis_kelamin: participant.jenis_kelamin,
    sekolah_asal: participant.sekolah_asal,
    umur_terhitung_bulan: participant.umur_terhitung_bulan,
    status_eligibility: participant.status_eligibility,
    desa_nama: participant.desa_nama,
    kecamatan_nama: participant.kecamatan_nama,
    kabupaten_nama: participant.kabupaten_nama,
    provinsi_nama: participant.provinsi_nama,
    version: participant.version, payment_status: participant.payment_status, payment_date: participant.payment_date,
    payment_reviewer: participant.payment_reviewer, payment_reviewed_at: participant.payment_reviewed_at,
    has_proof: Boolean(participant.bukti_transfer_mime),
    konfirmasi_ketentuan_biaya: participant.konfirmasi_ketentuan_biaya,
    created_at: participant.created_at,
    deleted_at: participant.deleted_at,
    deleted_by: participant.deleted_by,
  };
}

function exportAttachment(bytes: Uint8Array, mime: string, filename: string): Response {
  return new Response(Buffer.from(bytes), {
    headers: {
      "Content-Type": mime,
      "Content-Disposition": `attachment; filename=\"${filename}\"`,
      "Cache-Control": "no-store, max-age=0",
      Pragma: "no-cache",
      "X-Content-Type-Options": "nosniff",
    },
  });
}

async function getAdminSession(request: Request): Promise<StaffSession | null> {
  return getStaffSession(request);
}
async function requireAdmin(request: Request, set: { status?: number | string }): Promise<StaffSession | null> {
  const session = await getAdminSession(request);
  if (!session) set.status = 401;
  return session;
}

function requireCsrf(request: Request, session: AdminSession, set: { status?: number | string }): boolean {
  if (csrfMatches(session, request.headers.get("x-csrf-token"))) return true;
  set.status = 403;
  return false;
}

async function verifyTurnstile(token: string, remoteIp: string): Promise<boolean> {
  if (!TURNSTILE_ENABLED) return true;
  if (!token) return false;
  try {
    const body = new URLSearchParams({ secret: TURNSTILE_SECRET_KEY, response: token, remoteip: remoteIp });
    const response = await fetch("https://challenges.cloudflare.com/turnstile/v0/siteverify", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body,
      signal: AbortSignal.timeout(5000),
    });
    if (!response.ok) return false;
    const result = await response.json() as { success?: boolean };
    return Boolean(result.success);
  } catch {
    return false;
  }
}

async function triggerN8n(recordId: string, values: WaitinglistRecordInput, groupUrl: string): Promise<string> {
  if (!N8N_WEBHOOK_URL) return "not_configured";
  const payload = {
    id: recordId,
    nama_ortu: values.nama_ortu,
    status_ortu: values.status_ortu,
    jalur_pendaftaran: values.jalur_pendaftaran,
    askar_anggota: values.askar_anggota,
    askar_divisi_bapak: values.askar_divisi_bapak,
    askar_divisi_ibu: values.askar_divisi_ibu,
    nama_anak: values.nama_anak,
    no_hp_wa: values.no_hp_wa,
    email: values.email,
    status_eligibility: values.status_eligibility,
    whatsapp_group_url: groupUrl,
  };
  try {
    const response = await fetch(N8N_WEBHOOK_URL, {
      method: "POST",
      headers: { "content-type": "application/json", "user-agent": "SPSB/1.0" },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(5000),
    });
    // The webhook responds as soon as n8n accepts the event; it cannot
    // confirm that Gmail or GoWA has completed delivery.
    return response.ok ? "queued" : "failed";
  } catch {
    console.error("n8n webhook delivery failed");
    return "failed";
  }
}

async function submitPublicWaitinglist(
  body: Record<string, unknown> & { bukti_transfer: File },
  request: Request,
  set: { status?: number | string },
  route: RegistrationPath,
) {
  if (!originIsSame(request)) {
    set.status = 403;
    return { error: "Permintaan lintas situs ditolak." };
  }
  const settings = await getSystemSettings();
  const status = registrationStatus(settings, route);
  if (status.registrationClosed) {
    set.status = 403;
    return { error: "Mohon Maaf Kuota Sudah Terpenuhi", code: "REGISTRATION_CLOSED" };
  }
  if (!status.registrationOpen) {
    set.status = 403;
    return { error: "Pendaftaran belum dibuka. Silakan kembali sesuai jadwal pembukaan." };
  }
  const ip = clientIp(request);
  if (!allowedRate(`submit:${ip}`, 8, 10 * 60)) {
    set.status = 429;
    return { error: "Terlalu banyak percobaan. Silakan coba lagi beberapa menit." };
  }
  if (String(body.website ?? "").trim()) {
    set.status = 201;
    return { id: randomBytes(8).toString("hex"), emailStatus: "skipped" };
  }
  if (!await verifyTurnstile(String(body.turnstile_token ?? ""), ip)) {
    set.status = 400;
    return { error: "Verifikasi anti-spam gagal. Silakan coba lagi." };
  }

  let values: WaitinglistRecordInput;
  try {
    values = validateWaitinglist({ ...body, jalur_pendaftaran: route }, settings);
  } catch (error) {
    set.status = 400;
    return { error: error instanceof Error ? error.message : "Data pendaftaran tidak valid." };
  }
  if (!values.email.endsWith("@gmail.com")) {
    set.status = 400;
    return { error: "Masukkan alamat Gmail yang valid, misalnya nama@gmail.com." };
  }

  const { id } = await createParticipant(values, body.bukti_transfer, null);
  const [emailStatus, paymentVerificationStatus] = await Promise.all([
    triggerN8n(id, values, settings.whatsappGroupUrl),
    queuePaymentProofCheck(id, request.url),
  ]);
  set.status = 201;
  return { id, emailStatus, paymentVerificationStatus, whatsappGroupUrl: settings.whatsappGroupUrl, jalurPendaftaran: route };
}

export const app = new Elysia({ name: "spsb-waitinglist" })
  .onRequest(async ({ request, set }) => {
    await authorizeStaffRequest(request);
    const path = new URL(request.url).pathname;
    const isMultipart = request.headers.get("content-type")?.toLowerCase().startsWith("multipart/form-data");
    const isProofUpload = ["POST", "PUT"].includes(request.method) && (path === "/api/waitinglist" || path === "/api/waitinglist/askar" || /^\/api\/admin\/waitinglist(?:\/[a-f0-9]{32})?$/.test(path)) && isMultipart;
    const isBrochureUpload = request.method === "POST" && path === "/api/admin/brochure" && isMultipart;
    const maxBytes = isBrochureUpload ? MAX_BROCHURE_REQUEST_BYTES : isProofUpload ? MAX_UPLOAD_REQUEST_BYTES : MAX_REQUEST_BYTES;
    const contentLength = Number(request.headers.get("content-length") ?? 0);
    if (contentLength > maxBytes) {
      set.status = 413;
      return { error: "Ukuran data terlalu besar." };
    }
  })
  .onAfterHandle(({ request, set }) => {
    set.headers["X-Content-Type-Options"] = "nosniff";
    set.headers["X-Frame-Options"] = "DENY";
    set.headers["Referrer-Policy"] = NODE_ENV === "production" ? "no-referrer" : "strict-origin-when-cross-origin";
    set.headers["X-DNS-Prefetch-Control"] = "off";
    set.headers["X-Permitted-Cross-Domain-Policies"] = "none";
    set.headers["Permissions-Policy"] = "camera=(), microphone=(), geolocation=()";
    set.headers["Content-Security-Policy"] = [
      "default-src 'self'",
      "script-src 'self' https://challenges.cloudflare.com",
      "style-src 'self'",
      "img-src 'self' data: https://challenges.cloudflare.com",
      "frame-src https://challenges.cloudflare.com",
      "connect-src 'self' https://challenges.cloudflare.com",
      "object-src 'none'",
      "base-uri 'self'",
      "form-action 'self'",
      "frame-ancestors 'none'",
    ].join("; ");
    if (NODE_ENV === "production" && COOKIE_SECURE) {
      set.headers["Strict-Transport-Security"] = "max-age=31536000";
    }
    if (new URL(request.url).pathname.startsWith("/api/")) {
      set.headers["Cache-Control"] = "no-store";
    }
  })
  .onError(({ code, set, error }) => {
    if (error instanceof ServiceError) { set.status = error.status; return { error: error.message, code: error.code }; }
    if (code === "NOT_FOUND") {
      set.status = 404;
      return { error: "Halaman tidak ditemukan." };
    }
    if (code === "VALIDATION") {
      set.status = 400;
      return { error: "Format data tidak valid." };
    }
    console.error("Unhandled request error code:", code);
    set.status = 500;
    return { error: "Terjadi kesalahan. Silakan coba kembali." };
  })
  .get("/", () => Bun.file(join(PUBLIC_DIR, "index.html")))
  .get("/askar", ({ set }) => {
    set.headers["X-Robots-Tag"] = "noindex";
    return Bun.file(join(PUBLIC_DIR, "index.html"));
  })
  .get("/admin", () => Bun.file(join(PUBLIC_DIR, "admin.html")))
  .get("/success", () => Bun.file(join(PUBLIC_DIR, "success.html")))
  .get("/app.css", () => Bun.file(join(PUBLIC_DIR, "app.css")))
  .get("/app.js", () => Bun.file(join(PUBLIC_DIR, "app.js")))
  .get("/admin.js", () => Bun.file(join(PUBLIC_DIR, "admin.js")))
  .get("/admin.css", () => Bun.file(join(PUBLIC_DIR, "admin.css")))
  .get("/success.js", () => Bun.file(join(PUBLIC_DIR, "success.js")))
  .get("/favicon.svg", () => Bun.file(join(PUBLIC_DIR, "favicon.svg")))
  .get("/logo-gq.png", () => Bun.file(join(PUBLIC_DIR, "logo-gq.png")))
  .get("/healthz", () => ({ status: "ok" }))
  .get("/readyz", async ({ set }) => {
    try {
      await db.execute(sql`SELECT 1`);
      return { status: "ready", database: "connected" };
    } catch {
      set.status = 503;
      return { status: "not_ready", database: "disconnected" };
    }
  })
  .get("/api/config", async ({ query, set }) => {
    const settings = await getSystemSettings();
    const status = registrationStatus(settings, query.jalur === "askar" ? "askar" : "umum");
    set.headers["Cache-Control"] = "no-store";
    return {
      cutoffDate: settings.cutoffDate,
      eligibleBirthdate: eligibleBirthdate(settings),
      minAgeYears: settings.minAgeYears,
      minAgeMonths: settings.minAgeMonths,
      whatsappGroupUrl: settings.whatsappGroupUrl,
      ...status,
      turnstileSiteKey: TURNSTILE_ENABLED ? TURNSTILE_SITE_KEY : "",
    };
  })
  .get("/api/brochure/status", async ({ set }) => {
    try {
      const [brochure, downloadCount, viewCount] = await Promise.all([
        brochureStatus(),
        getBrochureCount(BROCHURE_DOWNLOAD_COUNT_KEY),
        getBrochureCount(BROCHURE_VIEW_COUNT_KEY),
      ]);
      return { available: brochure.available, downloadCount, viewCount };
    } catch {
      set.status = 503;
      return { error: "Informasi brosur belum dapat dimuat." };
    }
  })
  .get("/api/brochure", async ({ query, request, set }) => {
    const countedView = query.preview === "view";
    const preview = countedView || query.preview === "1";
    const bytes = await readBrochure();
    if (!bytes) {
      set.status = 404;
      return { error: "Brosur belum tersedia." };
    }
    const mime = detectBrochureMime(bytes);
    if (!mime) {
      set.status = 404;
      return { error: "Brosur belum tersedia." };
    }
    const extension = mime === "image/png" ? "png" : "jpg";
    const response = new Response(new Uint8Array(bytes), {
      headers: {
        "Content-Type": mime,
        "Content-Disposition": `${preview ? "inline" : "attachment"}; filename="brosur-spsb-2027.${extension}"`,
        "Cache-Control": "no-store, max-age=0",
        "X-Content-Type-Options": "nosniff",
      },
    });
    if (countedView && request.method === "GET") {
      try {
        await recordBrochureCount(BROCHURE_VIEW_COUNT_KEY);
      } catch {
        console.error("Failed to record brochure view");
      }
    } else if (!preview && request.method === "GET") {
      try {
        await recordBrochureCount(BROCHURE_DOWNLOAD_COUNT_KEY);
      } catch {
        set.status = 503;
        return { error: "Brosur belum dapat diunduh. Silakan coba lagi." };
      }
    }
    return response;
  })
  .get("/api/regions/:level", async ({ params, query, set }) => {
    try {
      return { items: await getRegions(params.level, query.parent_id ?? "") };
    } catch (error) {
      set.status = error instanceof Error && error.message.startsWith("Data wilayah") ? 503 : 400;
      return { error: error instanceof Error ? error.message : "Data wilayah tidak tersedia." };
    }
  }, {
    params: t.Object({ level: t.String({ maxLength: 24 }) }),
    query: t.Object({ parent_id: t.Optional(t.String({ maxLength: 20 })) }),
  })
  .post("/api/waitinglist", ({ body, request, set }) => submitPublicWaitinglist(body, request, set, "umum"), { body: waitinglistBody })
  .post("/api/waitinglist/askar", ({ body, request, set }) => submitPublicWaitinglist(body, request, set, "askar"), { body: waitinglistBody })
  .post("/api/internal/payment-verification/:id", async ({ params, body }) => {
    return acceptOcrPaymentVerification(params.id, body);
  }, {
    params: t.Object({ id: t.String({ pattern: "^[a-f0-9]{32}$" }) }),
    body: t.Object({
      version: t.Integer({ minimum: 1 }),
      proof_id: t.String({ pattern: "^[a-f0-9]{32}$" }),
      signature: t.String({ pattern: "^[a-f0-9]{64}$" }),
      amount: t.Number(),
      payment_date: t.String({ minLength: 10, maxLength: 10, pattern: "^\\d{4}-\\d{2}-\\d{2}$" }),
      receipt_attempt_id: t.String({ pattern: "^[a-f0-9]{32}$" }),
      receipt_signature: t.String({ pattern: "^[a-f0-9]{64}$" }),
      execution_id: t.Optional(t.String({ minLength: 1, maxLength: 80 })),
    }),
  })
  .post("/api/internal/payment-manual-approval/:id", async ({ params, body }) => {
    return acceptManualPaymentApproval(params.id, body);
  }, {
    params: t.Object({ id: t.String({ pattern: "^[a-f0-9]{32}$" }) }),
    body: t.Object({
      version: t.Integer({ minimum: 1 }),
      proof_id: t.String({ pattern: "^[a-f0-9]{32}$" }),
      signature: t.String({ pattern: "^[a-f0-9]{64}$" }),
      payment_date: t.Optional(t.String({ minLength: 10, maxLength: 10, pattern: "^\\d{4}-\\d{2}-\\d{2}$" })),
      receipt_attempt_id: t.String({ pattern: "^[a-f0-9]{32}$" }),
      receipt_signature: t.String({ pattern: "^[a-f0-9]{64}$" }),
      execution_id: t.Optional(t.String({ minLength: 1, maxLength: 80 })),
    }),
  })
  .post("/api/internal/payment-receipt-log/:id", ({ params, body }) => recordPaymentReceiptEvent(params.id, body), {
    params: t.Object({ id: t.String({ pattern: "^[a-f0-9]{32}$" }) }),
    body: t.Object({
      attempt_id: t.String({ pattern: "^[a-f0-9]{32}$" }),
      version: t.Integer({ minimum: 1 }),
      proof_id: t.String({ pattern: "^[a-f0-9]{32}$" }),
      signature: t.String({ pattern: "^[a-f0-9]{64}$" }),
      event: t.Union([t.Literal("telegram_proof_sent"), t.Literal("telegram_proof_failed"), t.Literal("manual_review_required"), t.Literal("manual_review_not_approved"), t.Literal("email_sent"), t.Literal("email_failed")]),
      method: t.Optional(t.Union([t.Literal("ocr"), t.Literal("telegram")])),
      execution_id: t.String({ minLength: 1, maxLength: 80 }),
      message_id: t.Optional(t.String({ maxLength: 160 })),
      detail: t.Optional(t.String({ maxLength: 2000 })),
    }),
  })
  .get("/api/admin/me", async ({ request }) => {
    const session = await getAdminSession(request);
    return { authenticated: Boolean(session), username: session?.username ?? null, csrfToken: session?.csrfToken ?? null, user: session?.user ?? null, role: session?.user.role ?? null, permissions: session?.user.permissions ?? [] };
  })
  .post("/api/admin/login", async ({ body, request, set }) => {
    if (!originIsSame(request)) {
      set.status = 403;
      return { error: "Permintaan lintas situs ditolak." };
    }
    const ip = clientIp(request);
    if (!allowedRate(`login:${ip}`, 8, 15 * 60)) {
      set.status = 429;
      return { error: "Terlalu banyak percobaan login. Silakan coba lagi nanti." };
    }
    const session = await authenticateStaff(body.username, body.password);
    if (!session) {
      set.status = 401;
      return { error: "Username atau password salah." };
    }
    set.headers["Set-Cookie"] = sessionCookie(session.token, SESSION_HOURS * 60 * 60);
    return { authenticated: true, username: session.user.username, csrfToken: session.csrfToken, user: session.user, role: session.user.role, permissions: session.user.permissions };
  }, {
    body: t.Object({ username: t.String({ maxLength: 120 }), password: t.String({ maxLength: 256 }) }),
  })
  .post("/api/admin/logout", async ({ request, set }) => {
    if (!originIsSame(request)) {
      set.status = 403;
      return { error: "Permintaan lintas situs ditolak." };
    }
    const session = await requireAdmin(request, set);
    if (!session) return { error: "Silakan login sebagai admin." };
    if (!requireCsrf(request, session, set)) return { error: "Sesi keamanan tidak valid." };
    await revokeSession(session);
    set.headers["Set-Cookie"] = sessionCookie("", 0);
    return { authenticated: false };
  })
  .get("/api/admin/system", async ({ request, set }) => {
    if (!await requireAdmin(request, set)) return { error: "Silakan login sebagai admin." };
    const base = {
      app: { status: "online", runtime: `Bun ${Bun.version}`, uptimeSeconds: Math.floor(process.uptime()) },
      database: { status: "offline" as "offline" | "online" },
      integrations: {
        n8nConfigured: Boolean(N8N_WEBHOOK_URL),
        paymentVerificationConfigured: Boolean(N8N_PAYMENT_WEBHOOK_URL),
        paymentReceiptConfigured: Boolean(N8N_PAYMENT_WEBHOOK_URL),
        turnstileEnabled: TURNSTILE_ENABLED,
      },
      settings: null as SystemSettings | null,
      settingsUpdatedAt: null as string | null,
    };
    try {
      const settings = await getSystemSettings();
      await db.execute(sql`SELECT 1`);
      base.database.status = "online";
      base.settings = settings;
      base.settingsUpdatedAt = await getSettingUpdatedAt();
    } catch {
      console.error("Admin system dashboard could not read database status");
    }
    return base;
  })
  .get("/api/admin/brochure", async ({ request, set }) => {
    if (!await requireAdmin(request, set)) return { error: "Silakan login sebagai admin." };
    return brochureStatus();
  })
  .post("/api/admin/brochure", async ({ body, request, set }) => {
    if (!originIsSame(request)) {
      set.status = 403;
      return { error: "Permintaan lintas situs ditolak." };
    }
    const session = await requireAdmin(request, set);
    if (!session) return { error: "Silakan login sebagai admin." };
    if (!requireCsrf(request, session, set)) return { error: "Sesi keamanan tidak valid." };
    try {
      const bytes = new Uint8Array(await body.brochure.arrayBuffer());
      validateBrochure(bytes);
      await saveBrochure(bytes);
      return { saved: true, brochure: await brochureStatus() };
    } catch (error) {
      if (error instanceof Error && (error.message.startsWith("Brosur harus") || error.message.startsWith("Ukuran brosur"))) {
        set.status = 400;
        return { error: error.message };
      }
      console.error("Failed to save brochure");
      set.status = 500;
      return { error: "Brosur belum dapat disimpan. Silakan coba kembali." };
    }
  }, { body: brochureUploadBody })
  .delete("/api/admin/brochure", async ({ request, set }) => {
    if (!originIsSame(request)) {
      set.status = 403;
      return { error: "Permintaan lintas situs ditolak." };
    }
    const session = await requireAdmin(request, set);
    if (!session) return { error: "Silakan login sebagai admin." };
    if (!requireCsrf(request, session, set)) return { error: "Sesi keamanan tidak valid." };
    try {
      await deleteBrochure();
      return { deleted: true };
    } catch {
      console.error("Failed to delete brochure");
      set.status = 500;
      return { error: "Brosur belum dapat dihapus. Silakan coba kembali." };
    }
  })
  .get("/api/admin/settings", async ({ request, set }) => {
    if (!await requireAdmin(request, set)) return { error: "Silakan login sebagai admin." };
    return {
      settings: await getSystemSettings(),
      updatedAt: await getSettingUpdatedAt(),
    };
  })
  .put("/api/admin/settings", async ({ body, request, set }) => {
    if (!originIsSame(request)) {
      set.status = 403;
      return { error: "Permintaan lintas situs ditolak." };
    }
    const session = await requireAdmin(request, set);
    if (!session) return { error: "Silakan login sebagai admin." };
    if (!requireCsrf(request, session, set)) return { error: "Sesi keamanan tidak valid." };
    let settings: SystemSettings;
    try {
      settings = validateSettings(body);
    } catch (error) {
      set.status = 400;
      return { error: error instanceof Error ? error.message : "Pengaturan tidak valid." };
    }
    try {
      await saveSystemSettings(settings);
      return { saved: true, settings, eligibleBirthdate: eligibleBirthdate(settings) };
    } catch {
      console.error("Failed to save system settings");
      set.status = 500;
      return { error: "Pengaturan belum dapat disimpan. Silakan coba kembali." };
    }
  }, { body: adminSettingsBody })
  .get("/api/admin/report", async ({ query, request, set }) => {
    if (!await requireAdmin(request, set)) return { error: "Silakan login sebagai admin." };
    const filterError = validateWaitinglistFilterQuery(query);
    if (filterError) {
      set.status = 400;
      return { error: filterError };
    }
    return buildWaitinglistReport(await adminDataset(query), query);
  }, { query: t.Object(waitinglistFilterProperties()) })
  .get('/api/admin/report.xlsx', async ({ query, request, set }) => {
    if (!await requireAdmin(request, set)) return { error: 'Silakan login sebagai admin.' };
    const error = validateWaitinglistFilterQuery(query);
    if (error) { set.status = 400; return { error }; }
    const report = buildWaitinglistReport(await adminDataset(query), query);
    return exportAttachment(await generateReportXlsx(report, query), 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', `laporan-spsb-${query.view ?? 'active'}.xlsx`);
  }, { query: t.Object(waitinglistFilterProperties()) })
  .get('/api/admin/filter-options', async ({ request, query, set }) => {
    if (!await requireAdmin(request, set)) return { error: 'Silakan login sebagai admin.' };
    const rows = (await adminDataset({ view: query.view })).map(row => decryptSensitiveRecord(row));
    return {
      reviewers: [...new Set(rows.map(row => row.payment_reviewer).filter(Boolean))].sort(),
      provinces: [...new Set(rows.map(row => row.provinsi_nama))].filter(Boolean).sort(),
      regions: [...new Map(rows.map(row => [`${row.provinsi_nama}\u0000${row.kabupaten_nama}\u0000${row.kecamatan_nama}`, { province: row.provinsi_nama, regency: row.kabupaten_nama, district: row.kecamatan_nama }])).values()],
      schools: [...new Set(rows.map(row => row.sekolah_asal?.trim()).filter(Boolean))].sort(),
    };
  }, { query: t.Object(waitinglistFilterProperties()) })
  .get("/api/admin/waitinglist/:id", async ({ params, request, set }) => {
    if (!await requireAdmin(request, set)) return { error: "Silakan login sebagai admin." };
    const [stored] = await db.select().from(calonSantriWaitinglist)
      .where(eq(calonSantriWaitinglist.id, params.id)).limit(1);
    if (!stored) {
      set.status = 404;
      return { error: "Data pendaftar tidak ditemukan." };
    }
    const participant = decryptSensitiveRecord(stored);
    return {
      ...participant,
      id: participant.id,
      nama_anak: participant.nama_anak,
      jenis_kelamin: participant.jenis_kelamin,
      sekolah_asal: participant.sekolah_asal,
      tanggal_lahir_anak: participant.tanggal_lahir_anak,
      umur_terhitung_bulan: participant.umur_terhitung_bulan,
      status_eligibility: participant.status_eligibility,
      nama_ortu: participant.nama_ortu,
      status_ortu: participant.status_ortu,
      no_hp_wa: participant.no_hp_wa,
      email: participant.email,
      provinsi_nama: participant.provinsi_nama,
      kabupaten_nama: participant.kabupaten_nama,
      kecamatan_nama: participant.kecamatan_nama,
      desa_nama: participant.desa_nama,
      konfirmasi_data: participant.konfirmasi_data,
      konfirmasi_bukti_transfer: participant.konfirmasi_bukti_transfer,
      konfirmasi_ketentuan_biaya: participant.konfirmasi_ketentuan_biaya,
      has_proof: Boolean(participant.bukti_transfer_mime),
      created_at: participant.created_at,
      deleted_at: participant.deleted_at,
      deleted_by: participant.deleted_by,
    };
  }, { params: t.Object({ id: t.String({ pattern: "^[a-f0-9]{32}$" }) }) })
  .post("/api/admin/waitinglist/:id/archive", async ({ params, body, request }) => {
    const session = (await getAdminSession(request))!;
    await changeLifecycle(params.id, true, validVersion(body.version), body.reason, session.username);
    return { archived: true };
  }, { params: t.Object({ id: t.String({ pattern: "^[a-f0-9]{32}$" }) }),
    body: t.Object({ version: t.Integer({ minimum: 1 }), reason: t.String({ minLength: 3, maxLength: 1000 }) }) })
  .post("/api/admin/waitinglist/:id/restore", async ({ params, body, request }) => {
    const session = (await getAdminSession(request))!;
    await changeLifecycle(params.id, false, validVersion(body.version), body.reason, session.username);
    return { restored: true };
  }, { params: t.Object({ id: t.String({ pattern: "^[a-f0-9]{32}$" }) }),
    body: t.Object({ version: t.Integer({ minimum: 1 }), reason: t.String({ minLength: 3, maxLength: 1000 }) }) })
  .get("/api/admin/waitinglist/:id/proof", async ({ params, query }) => {
    const [row] = await db.select().from(calonSantriWaitinglist).where(eq(calonSantriWaitinglist.id, params.id)).limit(1);
    if (!row) throw new ServiceError(404, "Data pendaftar tidak ditemukan.");
    const { bytes, mime } = await readProof(row, query.version);
    const extension = mime === "image/jpeg" ? "jpg" : mime === "image/png" ? "png" : "pdf";
    return exportAttachment(bytes, mime, `bukti-transfer.${extension}`);
  }, { params: t.Object({ id: t.String({ pattern: "^[a-f0-9]{32}$" }) }), query: t.Object({ version: t.Optional(t.String({ pattern: "^[a-f0-9]{32}$" })) }) })
  .get("/api/admin/waitinglist", async ({ query, request, set }) => {
    if (!await requireAdmin(request, set)) return { error: "Silakan login sebagai admin." };
    const filterError = validateWaitinglistFilterQuery(query);
    if (filterError) {
      set.status = 400;
      return { error: filterError };
    }
    const pageSize = Number(query.page_size ?? '25');
    const parsedPage = Number.parseInt(query.page ?? "1", 10);
    let page = Number.isFinite(parsedPage) ? Math.max(1, Math.min(parsedPage, 1_000_000)) : 1;
    const view = query.view ?? "active";
    const lifecycleFilter = lifecycleCondition(query);
    const filtersActive = hasWaitinglistFilters(query);
    if (!filtersActive && (!query.sort || query.sort === 'newest')) {
      const totalRows = await db.select({ total: count() }).from(calonSantriWaitinglist).where(lifecycleFilter);
      const total = totalRows[0]?.total ?? 0;
      page = Math.min(page, Math.max(1, Math.ceil(total / pageSize)));
      const storedRows = await db.select().from(calonSantriWaitinglist)
        .where(lifecycleFilter).orderBy(desc(calonSantriWaitinglist.created_at), calonSantriWaitinglist.id)
        .limit(pageSize).offset((page - 1) * pageSize);
      return {
        rows: storedRows.map(participantListDto),
        total,
        page,
        pageSize,
        pages: Math.max(1, Math.ceil(total / pageSize)),
      };
    }
    const filteredRows = await adminDataset(query);
    const total = filteredRows.length;
    page = Math.min(page, Math.max(1, Math.ceil(total / pageSize)));
    const rows = filteredRows.slice((page - 1) * pageSize, page * pageSize)
      .map(participantListDto);
    return { rows, total, page, pageSize, pages: Math.max(1, Math.ceil(total / pageSize)) };
  }, {
    query: t.Object({
      ...waitinglistFilterProperties(),
      page: t.Optional(t.String({ maxLength: 12 })),
      view: t.Optional(t.Union([t.Literal("active"), t.Literal("archived"), t.Literal("all")])),
    }),
  })
  .get("/api/admin/waitinglist/:id/export.pdf", async ({ params, request, set }) => {
    if (!await requireAdmin(request, set)) return { error: "Silakan login sebagai admin." };
    const storedRows = await db.select().from(calonSantriWaitinglist)
      .where(eq(calonSantriWaitinglist.id, params.id)).limit(1);
    const stored = storedRows[0];
    if (!stored) {
      set.status = 404;
      return { error: "Data pendaftar tidak ditemukan." };
    }
    const record: ParticipantExportRecord = decryptSensitiveRecord(stored);
    const bytes = await generateParticipantPdf(record);
    return exportAttachment(bytes, "application/pdf", `spsb-2027-${params.id}.pdf`);
  }, { params: t.Object({ id: t.String({ pattern: "^[a-f0-9]{32}$" }) }) })
  .get("/api/admin/waitinglist/:id/export.xlsx", async ({ params, request, set }) => {
    if (!await requireAdmin(request, set)) return { error: "Silakan login sebagai admin." };
    const storedRows = await db.select().from(calonSantriWaitinglist)
      .where(eq(calonSantriWaitinglist.id, params.id)).limit(1);
    const stored = storedRows[0];
    if (!stored) {
      set.status = 404;
      return { error: "Data pendaftar tidak ditemukan." };
    }
    const record: ParticipantExportRecord = decryptSensitiveRecord(stored);
    const bytes = await generateParticipantXlsx(record);
    return exportAttachment(
      bytes,
      "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
      `spsb-2027-${params.id}.xlsx`,
    );
  }, { params: t.Object({ id: t.String({ pattern: "^[a-f0-9]{32}$" }) }) })
  .get("/api/admin/export.xlsx", async ({ query, request, set }) => {
    if (!await requireAdmin(request, set)) return { error: "Silakan login sebagai admin." };
    const filterError = validateWaitinglistFilterQuery(query);
    if (filterError) {
      set.status = 400;
      return { error: filterError };
    }
    const rows = (await adminDataset(query)).map(row => decryptSensitiveRecord(row));
    const bytes = await generateParticipantsXlsx(rows, { scope: query.view === 'all' ? 'Aktif dan arsip' : query.view === 'archived' ? 'Arsip' : 'Aktif', filters: describeFilters(query) });
    return exportAttachment(
      bytes,
      "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
      `waitinglist-spsb-2027${query.view === 'archived' ? '-arsip' : ''}.xlsx`,
    );
  }, { query: t.Object(waitinglistFilterProperties()) })
  .get('/api/admin/export.pdf', async ({ query }) => {
    const error = validateWaitinglistFilterQuery(query); if (error) throw new ServiceError(400, error);
    const rows = (await adminDataset(query)).map(row => decryptSensitiveRecord(row));
    const scope = query.view === 'all' ? 'Aktif dan arsip' : query.view === 'archived' ? 'Arsip' : 'Aktif';
    return exportAttachment(await generateParticipantsPdf(rows, { scope, filters: describeFilters(query) }), 'application/pdf', 'pendaftar-spsb-2027.pdf');
  }, { query: t.Object(waitinglistFilterProperties()) })
  .get('/api/admin/report.pdf', async ({ query }) => {
    const error = validateWaitinglistFilterQuery(query); if (error) throw new ServiceError(400, error);
    return exportAttachment(await generateReportPdf(buildWaitinglistReport(await adminDataset(query), query), query), 'application/pdf', 'laporan-spsb-2027.pdf');
  }, { query: t.Object(waitinglistFilterProperties()) })
  .get('/api/admin/payments/export.pdf', async ({ query }) => {
    const filters = { ...query, view: query.view || 'all' };
    const error = validateWaitinglistFilterQuery(filters); if (error) throw new ServiceError(400, error);
    const rows = (await adminDataset(filters)).map(row => decryptSensitiveRecord(row));
    return exportAttachment(await generateParticipantsPdf(rows, { scope: filters.view === 'all' ? 'Aktif dan arsip' : filters.view === 'archived' ? 'Arsip' : 'Aktif', filters: describeFilters(filters) }, true), 'application/pdf', 'pembayaran-spsb-2027.pdf');
  }, { query: t.Object(waitinglistFilterProperties()) })
  .get('/api/admin/payments/export.xlsx', async ({ query }) => {
    const filters = { ...query, view: query.view || 'all' };
    const error = validateWaitinglistFilterQuery(filters); if (error) throw new ServiceError(400, error);
    return exportAttachment(await generatePaymentsXlsx((await adminDataset(filters)).map(row => decryptSensitiveRecord(row)), { scope: filters.view === 'all' ? 'Aktif dan arsip' : filters.view === 'archived' ? 'Arsip' : 'Aktif', filters: describeFilters(filters) }), 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', 'pembayaran-spsb-2027.xlsx');
  }, { query: t.Object(waitinglistFilterProperties()) })
  .get("/api/admin/export.csv", async ({ query, request, set }) => {
    if (!await requireAdmin(request, set)) return { error: "Silakan login sebagai admin." };
    const filterError = validateWaitinglistFilterQuery(query);
    if (filterError) {
      set.status = 400;
      return { error: filterError };
    }
    const rows = (await adminDataset(query)).map(row => decryptSensitiveRecord(row));
    const output: string[][] = [[
      "ID", "Jalur Pendaftaran", "Anggota Asatidz/Karyawan Tunas Ilmu", "Divisi Karyawan Bapak", "Divisi Karyawan Ibu", "Nama Anak", "Jenis Kelamin", "Sekolah Asal", "Tanggal Lahir", "Umur Tercatat Saat Daftar (bulan)",
      "Status Kelayakan", "Persetujuan Ketentuan Biaya", "Nama Orang Tua", "Status Orang Tua", "Provinsi", "Kabupaten/Kota",
      "Kecamatan", "Desa/Kelurahan", "WhatsApp", "Email", "Tanggal Submit",
      'Persetujuan Data', 'Konfirmasi Lampiran', 'Metadata Lampiran', 'Status Data', 'Waktu Arsip', 'Diarsipkan Oleh', 'Status pembayaran', 'Tanggal bayar', 'Nominal tervalidasi (Rp)', 'Pemeriksa', 'Waktu pemeriksaan', 'Catatan pembayaran',
    ]];
    for (const row of rows) {
      output.push([
        csvSafe(row.id), row.jalur_pendaftaran === 'askar' ? 'Jalur Askar' : 'Jalur umum',
        ({ bapak: 'Bapak', ibu: 'Ibu', keduanya: 'Bapak & Ibu' } as Record<string, string>)[row.askar_anggota || ''] || '',
        csvSafe(row.askar_divisi_bapak || ''), csvSafe(row.askar_divisi_ibu || ''), csvSafe(row.nama_anak),
        csvSafe(row.jenis_kelamin === "putra" ? "Putra" : row.jenis_kelamin === "putri" ? "Putri" : "Belum dicatat"),
        csvSafe(row.sekolah_asal || ""), csvSafe(row.tanggal_lahir_anak), Number.isFinite(row.umur_terhitung_bulan) ? String(row.umur_terhitung_bulan) : 'Belum tercatat', csvSafe(row.status_eligibility),
        csvSafe(row.konfirmasi_ketentuan_biaya === 1 ? "Setuju" : "Belum dicatat"), csvSafe(row.nama_ortu),
        csvSafe(row.status_ortu), csvSafe(row.provinsi_nama), csvSafe(row.kabupaten_nama),
        csvSafe(row.kecamatan_nama), csvSafe(row.desa_nama), csvSafe(row.no_hp_wa),
        csvSafe(row.email), csvSafe(row.created_at),
        row.konfirmasi_data === 1 ? 'Setuju' : 'Belum dicatat',
        row.konfirmasi_bukti_transfer === 1 ? 'Dikonfirmasi' : 'Belum dicatat',
        row.bukti_transfer_mime ? 'Tercatat (belum diverifikasi)' : 'Belum dicatat',
        row.deleted_at ? 'Arsip' : 'Aktif', csvSafe(row.deleted_at || ''), csvSafe(row.deleted_by || ''), csvSafe(row.payment_status), csvSafe(row.payment_date || ''), row.payment_status === 'verified' ? '150000' : '0', csvSafe(row.payment_reviewer || ''), csvSafe(row.payment_reviewed_at || ''), csvSafe(row.payment_note || ''),
      ]);
    }
    const csv = `\uFEFF${output.map((line) => line.map((value) => `"${value.replaceAll('"', '""')}"`).join(",")).join("\r\n")}`;
    set.headers["Content-Type"] = "text/csv; charset=utf-8";
    set.headers["Content-Disposition"] = `attachment; filename="waitinglist-spsb-2027${query.view === 'archived' ? '-arsip' : ''}.csv"`;
    set.headers["Cache-Control"] = "no-store, max-age=0";
    set.headers.Pragma = "no-cache";
    return csv;
  }, {
    query: t.Object({
      ...waitinglistFilterProperties(),
      page: t.Optional(t.String({ maxLength: 12 })),
    }),
  })
  .use(adminManagementRoutes);

async function main(): Promise<void> {
  assertProductionSecurityConfig();
  await mkdir(DATA_DIR, { recursive: true });
  await mkdir(PAYMENT_PROOF_DIR, { recursive: true, mode: 0o700 });
  await chmod(PAYMENT_PROOF_DIR, 0o700);
  await migrate(db, { migrationsFolder: resolve(import.meta.dir, "../drizzle") });
  await encryptLegacyWaitinglistRows();
  await seedSystemSettings();
  await seedStaffAdmin();
  app.listen({ hostname: HOST, port: PORT, maxRequestBodySize: MAX_BROCHURE_REQUEST_BYTES });
  console.info(`SPSB application listening on http://${app.server?.hostname ?? HOST}:${app.server?.port ?? PORT}`);
  console.info(`Environment: ${NODE_ENV}`);
  if (!ADMIN_PASSWORD_CONFIGURED) {
    console.warn("Admin login uses a temporary password that is not printed; set ADMIN_PASSWORD to make the login usable.");
  }
  if (!APP_SECRET_CONFIGURED) {
    console.warn("WARNING: APP_SECRET is temporary; set a persistent secret before deployment.");
  }
  process.on("SIGTERM", async () => {
    await app.stop();
    await closeDatabase();
    process.exit(0);
  });
  process.on("SIGINT", async () => {
    await app.stop();
    await closeDatabase();
    process.exit(0);
  });
}

if (import.meta.main) await main();
