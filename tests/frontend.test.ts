import { describe, expect, test } from "bun:test";
import { readFile } from "node:fs/promises";

const pages = ["index.html", "admin.html", "success.html"];

async function pageSource(page: string): Promise<string> {
  return readFile(new URL(`../public/${page}`, import.meta.url), "utf8");
}

async function stylesheet(): Promise<string> {
  return readFile(new URL("../public/app.css", import.meta.url), "utf8");
}

function colorToken(css: string, name: string): string {
  const value = css.match(new RegExp(`${name}:\\s*(#[0-9a-fA-F]{6})`))?.[1];
  if (!value) throw new Error(`Missing CSS color token ${name}`);
  return value;
}

function contrastRatio(foreground: string, background: string): number {
  const luminance = (color: string) => {
    const channels = [1, 3, 5].map((index) => Number.parseInt(color.slice(index, index + 2), 16) / 255);
    const linear = channels.map((channel) => channel <= 0.04045
      ? channel / 12.92
      : ((channel + 0.055) / 1.055) ** 2.4);
    return linear[0] * 0.2126 + linear[1] * 0.7152 + linear[2] * 0.0722;
  };
  const [lighter, darker] = [luminance(foreground), luminance(background)].sort((a, b) => b - a);
  return (lighter + 0.05) / (darker + 0.05);
}

function attributes(source: string, name: string): string[] {
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return [...source.matchAll(new RegExp(`\\b${escaped}=["']([^"']*)["']`, "g"))]
    .map((match) => match[1]);
}

describe("frontend accessibility contracts", () => {
  for (const page of pages) {
    test(`${page} has unique IDs and valid in-page/ARIA references`, async () => {
      const html = await pageSource(page);
      expect(html).toContain('href="/logo-gq.png" type="image/png"');
      expect(html).toContain('class="brand-logo" src="/logo-gq.png"');
      expect(html).toContain('name="description"');
      expect(html).toMatch(/<link rel="stylesheet" href="\/app\.css\?v=[^"]+">/);
      const ids = attributes(html, "id");
      const idSet = new Set(ids);
      expect(idSet.size).toBe(ids.length);

      for (const attribute of ["aria-describedby", "aria-labelledby", "aria-controls"]) {
        for (const value of attributes(html, attribute)) {
          for (const id of value.split(/\s+/).filter(Boolean)) expect(idSet.has(id)).toBe(true);
        }
      }
      for (const target of [...html.matchAll(/\bhref="#([^"']+)"/g)].map((match) => match[1])) {
        expect(idSet.has(target)).toBe(true);
      }
    });
  }

  test("public footer does not advertise the admin entry point", async () => {
    const html = await pageSource("index.html");
    expect(attributes(html, "href")).not.toContain("/admin");
    const footer = html.match(/<footer\b[^>]*>([\s\S]*?)<\/footer>/)?.[1];
    expect(footer).toBeDefined();
    expect(footer).not.toContain("Panitia");
    expect(footer).toContain('class="brand footer-brand"');
    expect(footer).toContain("Kelompok Tahfidz · Sistem Pendaftaran Santri Baru");
    expect(footer).toContain("© SPSB 2027");
  });

  test("public form has a keyboard skip link, explicit validation summary, and live status", async () => {
    const html = await pageSource("index.html");
    expect(html).toContain('class="skip-link"');
    expect(html).toContain('id="validation-summary"');
    expect(html).toContain('aria-live="polite"');
    expect(html).toContain('id="waitinglist-form"');
    expect(html).toContain('id="opening-countdown"');
    expect(html).toContain('id="opening-title">Segera <em>Dibuka.</em>');
    expect(html).not.toContain("PENDAFTARAN BELUM DIBUKA");
    expect(html).toContain("Kelompok Tahfidz Griya Qur'an Tunas Ilmu");
    expect(html).toContain("1449 H / 2027-2028 M");
    expect(html).toContain('id="countdown-clock" role="timer"');
    expect(html).toContain('aria-live="off"');
    for (const unit of ["days", "hours", "minutes", "seconds"]) expect(html).toContain(`id="countdown-${unit}"`);
    expect(html).toContain('id="countdown-schedule" aria-live="polite"');
    expect(html).toContain('src="/app.js?v=2027-gmail-v2"');
    expect(html).toContain('Mohon Maaf Kuota Sudah Terpenuhi');
    expect(html).toContain('Bapak/Ibu bisa mendaftarkan Ananda di Tahun Ajaran depan <em>InyaaAllah</em>.');
    expect(html).toContain('Terima kasih<br><em>Baarakallahu fiikum</em>');
    expect(html).not.toMatch(/href=["'][^"']*\/askar\b/);
    expect(html).toContain('id="view-brochure" type="button" aria-haspopup="dialog" aria-controls="brochure-dialog">Lihat Brosur');
    expect(html).toContain('id="brochure-dialog" aria-labelledby="brochure-title"');
    expect(html).toContain('id="download-brochure" type="button"');
    expect(html).toContain('id="brochure-feedback" role="status" aria-live="polite"');
    expect(html).toContain('id="brochure-view-count" role="status" aria-live="polite" hidden');
    expect(html.indexOf('id="brochure-view-count"')).toBeGreaterThan(html.indexOf('id="view-brochure"'));
    expect(html).toContain('hidden>Sudah dilihat <strong id="brochure-view-number"></strong> kali</p>');
    expect(html).toContain('href="https://wa.me/6285173394373"');
    expect(html).toContain('aria-label="Pertanyaan/Informasi: 085173394373 (Admin Griya Qur\'an), buka WhatsApp"');
    expect(html).toContain('<strong>Pertanyaan / Informasi</strong>');
    expect(html).toContain('<span class="countdown-contact-detail">085173394373 · Admin Griya Qur\'an</span>');
    expect(html).toContain('class="contact-arrow" aria-hidden="true"');
    expect(html).toContain('name="jenis_kelamin" type="radio" value="putra" required');
    expect(html).toContain('name="jenis_kelamin" type="radio" value="putri"');
    expect(html).toContain('id="sekolah-asal" name="sekolah_asal" type="text"');
    expect(html).toContain("Contoh: TAUD Griya Qur'an");
    expect(html).toContain("Kirim Bukti Biaya Pendaftaran");
    expect(html).toContain("Saya sudah kirim bukti transfer biaya pendaftaran Rp. 150.000.");
    expect(html).toContain('<h4 id="payment-details-title">Informasi transfer</h4>');
    expect(html).toContain('<dt>Bank</dt><dd>Bank Syariah Indonesia (BSI)</dd>');
    expect(html).toContain('<dt>Atas nama</dt><dd>An. Muhamad Riana Yudianto</dd>');
    expect(html).toContain('<div class="payment-account-row"><dt>Nomor rekening</dt>');
    expect(html).toContain("7355331193");
    expect(html).toContain('id="copy-account-number" type="button" aria-describedby="account-copy-status"');
    expect(html).toContain('id="account-copy-status" role="status" aria-live="polite"');
    expect(html).toContain('id="payment-account-number">7355331193</span>');
    const css = await stylesheet();
    expect(css).toContain(".copy-account-button { min-width: 70px; min-height: 44px;");
    expect(css).toContain(".payment-details { width: min(440px, calc(100% - 29px));");
    expect(css).toContain(".payment-details dl > .payment-account-row { margin-top: 8px;");
    expect(css).toContain(".payment-account-value { display: flex; flex-wrap: wrap; align-items: center;");
    expect(css).toContain(".payment-details dl > div { padding: 8px 0; grid-template-columns: 1fr;");
    expect(html.indexOf('class="payment-details"')).toBeGreaterThan(html.indexOf("Saya sudah kirim bukti transfer biaya pendaftaran Rp. 150.000."));
    expect(html.indexOf('class="payment-details"')).toBeLessThan(html.indexOf('id="bukti-transfer" name="bukti_transfer" type="file"'));
    expect(html).toContain('aria-labelledby="payment-details-title"');
    expect(html).toContain('id="bukti-transfer" name="bukti_transfer" type="file"');
    expect(html).toContain('accept=".jpg,.jpeg,.png,.pdf,image/jpeg,image/png,application/pdf"');
    expect(html).toContain('class="upload-control"');
    expect(html).toContain('class="upload-icon" aria-hidden="true">↑</span>');
    expect(html).toContain("Upload Bukti Transfer");
    expect(html).toContain('id="konfirmasi-ketentuan-biaya" name="konfirmasi_ketentuan_biaya" type="checkbox"');
    expect(html).toContain("Saya menyatakan setuju bahwa biaya pendaftaran digunakan untuk keperluan administrasi SPSB 2027.");
    expect(html).toContain("Apabila saya mengundurkan diri setelah melakukan pembayaran, maka biaya tersebut tidak dapat dikembalikan dengan alasan apa pun.");
    expect(html).toContain("SISTEM PENERIMAAN SANTRI BARU");
    expect(html).toContain('<h1><span class="hero-title-primary">Kelompok Tahfidz Griya Qur\'an</span><br><em>Tunas Ilmu</em></h1>');
    expect(html).toContain("Isi data dengan teliti pada form di bawah ini.");
    expect(html).toContain("Pastikan data sudah benar sebelum dikirim ke panitia.");
    expect(html).toContain("Tanggal lahir minimal <b id=\"deadline-label\">1 Januari 2021</b> atau sebelum tanggal tersebut.");
    expect(html).toContain("Periksa kembali data, kemudian kirim formulir.");
    expect(html).toContain("Halaman ini adalah formulir pendaftaran, bukan penentu hasil seleksi.");
    expect(html).toContain("Formulir pendaftaran santri baru");
    expect(html).toContain("Kirim pendaftaran");
    expect(html).toContain("Data boleh digunakan untuk keperluan informasi dan pendataan SPSB 2027.");
    expect(html).not.toContain("pendaftaran minat, bukan pendaftaran resmi");
    expect(html).toContain('id="turnstile-status"');
  });

  test("public Gmail input accepts a username or a complete Gmail address", async () => {
    const html = await pageSource("index.html");
    const input = html.match(/<input id="email-orang-tua"[^>]+>/)?.[0] ?? "";
    expect(input).toContain(" required>");
    expect(html).toContain('id="gmail-domain" aria-hidden="true">@gmail.com</span>');
    const pattern = input.match(/\spattern="([^"]+)"/)?.[1];
    expect(pattern).toBeDefined();
    const gmail = new RegExp(`^(?:${pattern!.replaceAll("&amp;", "&")})$`, "v");
    for (const value of ["aminah", "aminah+pendaftaran@GMAIL.COM"]) expect(gmail.test(value)).toBe(true);
    for (const value of ["", "aminah@", "aminah@example.com", "aminah@gmail.com.example"]) expect(gmail.test(value)).toBe(false);
  });

  test("success confirmation states that registration was received, not selected", async () => {
    const html = await pageSource("success.html");
    expect(html).toContain("PENDAFTARAN SPSB 2027 TERKIRIM");
    expect(html).toContain("bukan pengumuman hasil seleksi");
    expect(html).not.toContain("Data waitinglist");
  });

  test("admin prioritizes filtered reports and participant work before configuration and monitoring", async () => {
    const html = await pageSource("admin.html");
    const positions = ["reports-panel", "waitinglist-panel", "settings-panel", "brochure-panel", "system-panel"]
      .map((id) => html.indexOf(`id="${id}"`));
    expect(positions.every((position) => position >= 0)).toBe(true);
    expect(positions).toEqual([...positions].sort((a, b) => a - b));
    expect(html).toContain('id="filter-reset"');
    expect(html).toContain('id="report-total"');
    expect(html).toContain('id="daily-report"');
    expect(html).toContain('id="area-report"');
    expect(html).toContain('id="participant-dialog"');
    expect(html).toContain('id="detail-eligibility"');
    expect(html).toContain('id="detail-transfer-consent"');
    expect(html).toContain('id="participant-view"');
    expect(html).toContain('id="archive-participant-button"');
    expect(html).toContain('id="restore-participant-button"');
    expect(html).toContain('aria-labelledby="waitinglist-title"');
    expect(html).toContain('aria-labelledby="settings-title"');
    expect(html).toContain('type="button">Arsipkan pendaftar</button>');
    expect(html).toContain('<option value="archived">Arsip (nonaktif)</option>');
    const scriptVersion = html.match(/src="\/admin\.js\?v=([^"\s]+)"/)?.[1];
    expect(scriptVersion).toBeTruthy();
    expect(html).toContain(`href="/admin.css?v=${scriptVersion}"`);
  });

  test("admin table and export controls are accessible and include every requested filter", async () => {
    const html = await pageSource("admin.html");
    expect(html).toContain("<caption");
    expect(attributes(html, "scope").filter((value) => value === "col").length).toBeGreaterThan(0);
    expect(html).toContain('aria-label="Navigasi dashboard"');
    expect(html).toContain('id="export-xlsx-button"');
    expect(html).toContain('name="openingCountdownEnabled"');
    expect(html).toContain('name="openingDateTime"');
    expect(html).toContain('name="askarOpeningDateTime"');
    for (const field of ["registrationClosed", "closingDateTime", "askarRegistrationClosed", "askarClosingDateTime"]) {
      expect(html).toContain(`name="${field}"`);
    }
    expect(html).toContain('id="brochure-form"');
    expect(html).toContain('name="brochure" accept=".jpg,.jpeg,.png,image/jpeg,image/png"');
    expect(html).toContain('id="brochure-alert" role="status"');
    expect(html).toContain('id="brochure-delete"');
    expect(html).toContain('id="export-button"');
    for (const name of ["jenis_kelamin", "tanggal_daftar_mulai", "tanggal_daftar_sampai", "tanggal_lahir_mulai", "tanggal_lahir_sampai"]) {
      expect(html).toContain(`name="${name}"`);
    }
    expect(html).toContain('role="group" aria-label="Ekspor data pendaftar"');
  });

  test("admin rows show payment-terms consent status", async () => {
    const adminScript = await readFile(new URL("../public/admin.js", import.meta.url), "utf8");
    expect(adminScript).toContain("Ketentuan biaya: disetujui");
    expect(adminScript).toContain("if (feeAccepted)");
    expect(adminScript).toContain("fee-consent-status accepted");
    expect(adminScript).not.toContain("Persetujuan biaya belum tercatat");
  });

  test("brochure counter remains simple and readable without badge decoration", async () => {
    const css = await stylesheet();
    const counter = css.match(/\.opening-contact \.brochure-view-count\s*\{([^}]+)\}/)?.[1];
    const number = css.match(/\.brochure-view-count strong\s*\{([^}]+)\}/)?.[1];
    if (!counter || !number) throw new Error("Missing brochure counter styles");
    for (const rule of [counter, number]) {
      expect(rule).not.toMatch(/\b(?:background|border|box-shadow)\s*:/);
      for (const background of ["#ffffff", "#f6f8f2", "#eaf1e8"]) {
        expect(contrastRatio(colorToken(rule, "color"), background)).toBeGreaterThanOrEqual(4.5);
      }
    }
  });

  test("primary palette text colors meet WCAG AA contrast on their intended surfaces", async () => {
    const css = await stylesheet();
    const white = colorToken(css, "--paper");
    const soft = colorToken(css, "--surface-muted");
    for (const token of ["--ink", "--text-secondary", "--green"]) {
      expect(contrastRatio(colorToken(css, token), white)).toBeGreaterThanOrEqual(4.5);
    }
    expect(contrastRatio(colorToken(css, "--green-dark"), soft)).toBeGreaterThanOrEqual(4.5);
    expect(css).toMatch(/\.radio-option input:checked \+ span\s*\{[^}]*color:\s*var\(--white\)[^}]*background:\s*var\(--green-dark\)/);
    expect(contrastRatio(colorToken(css, "--white"), colorToken(css, "--green-dark"))).toBeGreaterThanOrEqual(4.5);
  });
});
