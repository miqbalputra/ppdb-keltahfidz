import { expect, test } from "bun:test";
import ExcelJS from "exceljs";
import { PDFDocument } from "pdf-lib";
import {
  generateParticipantPdf,
  generateParticipantXlsx,
  generateParticipantsXlsx,
  type ParticipantExportRecord,
} from "../src/lib/participant-export";

const formulaLikeName = '=HYPERLINK("https://example.test","Buka")';
const record: ParticipantExportRecord = {
  id: "0123456789abcdef0123456789abcdef",
  nama_ortu: "Siti Aminah",
  status_ortu: "ibu",
  nama_anak: formulaLikeName,
  jenis_kelamin: "putri",
  sekolah_asal: "TAUD Griya Qur'an",
  bukti_transfer_mime: "application/pdf",
  tanggal_lahir_anak: "2021-01-05",
  umur_terhitung_bulan: 73,
  status_eligibility: "eligible",
  provinsi_nama: "Jawa Barat",
  kabupaten_nama: "Kota Bandung",
  kecamatan_nama: "Sukasari",
  desa_nama: "Sukarasa",
  no_hp_wa: "6281234567890",
  email: "amina@example.test",
  konfirmasi_data: 1,
  konfirmasi_bukti_transfer: 1,
  konfirmasi_ketentuan_biaya: 1,
  created_at: "2027-02-02T10:30:00.000Z",
};

test("individual PDF has a valid PDF signature and contains only form data, not proof bytes", async () => {
  const pdfBytes = await generateParticipantPdf(record);
  expect(new TextDecoder().decode(pdfBytes.subarray(0, 5))).toBe("%PDF-");
  const document = await PDFDocument.load(pdfBytes);
  expect(document.getPageCount()).toBeGreaterThan(0);
  expect(Buffer.from(pdfBytes).toString("latin1")).not.toContain("PAYMENT_PROOF_BYTES_ONLY");
});

test("individual Excel exports readable participant fields as literal string cells", async () => {
  const bytes = await generateParticipantXlsx(record);
  expect(bytes[0]).toBe(0x50);
  expect(bytes[1]).toBe(0x4b);
  const workbook = new ExcelJS.Workbook();
  await workbook.xlsx.load(Buffer.from(bytes) as unknown as Parameters<typeof workbook.xlsx.load>[0]);
  const worksheet = workbook.getWorksheet("Data Peserta");
  expect(worksheet).toBeDefined();
  const labels = worksheet!.getColumn(1).values;
  const nameRow = labels.indexOf("Nama calon santri");
  const pathRow = labels.indexOf("Jalur pendaftaran");
  expect(nameRow).toBeGreaterThan(0);
  expect(pathRow).toBeGreaterThan(0);
  const nameCell = worksheet!.getRow(nameRow).getCell(2);
  expect(nameCell.value).toBe(formulaLikeName);
  expect(nameCell.type).toBe(ExcelJS.ValueType.String);
  expect(worksheet!.getRow(pathRow).getCell(2).value).toBe("Jalur umum");
  const cells: string[] = [];
  worksheet!.eachRow((row) => row.eachCell((cell) => cells.push(String(cell.value ?? ""))));
  for (const value of [
    "ID pendaftaran", record.id, "Jenis kelamin", "Putri", "Sekolah asal", record.sekolah_asal!,
    "Tanggal lahir", "05/01/2021", "Umur saat mendaftar", "6 tahun 1 bulan", "Memenuhi kriteria",
    record.nama_ortu, "Ibu", record.no_hp_wa, record.email, record.provinsi_nama, record.kabupaten_nama,
    record.kecamatan_nama, record.desa_nama, "Disetujui", "Dikonfirmasi", "Berkas terunggah (diunduh terpisah)",
    "02/02/2027 17:30 WIB",
  ]) expect(cells).toContain(value);
  expect(worksheet!.getColumn(1).values).toContain("Persetujuan ketentuan biaya");
});

test("bulk Excel has one participant per row and keeps formula-like names as text", async () => {
  const second = {
    ...record,
    id: "fedcba9876543210fedcba9876543210",
    nama_anak: "Ahmad",
    jalur_pendaftaran: "askar",
    askar_anggota: "bapak",
    askar_divisi_bapak: "Pengkaderan Da'i",
  };
  const bytes = await generateParticipantsXlsx([record, second]);
  const workbook = new ExcelJS.Workbook();
  await workbook.xlsx.load(Buffer.from(bytes) as unknown as Parameters<typeof workbook.xlsx.load>[0]);
  const worksheet = workbook.getWorksheet("Data Pendaftar");
  expect(worksheet).toBeDefined();
  expect(worksheet!.rowCount).toBe(3);
  const columns = new Map<ExcelJS.CellValue, number>();
  worksheet!.getRow(1).eachCell((cell, column) => columns.set(cell.value, column));
  const nameColumn = columns.get("Nama calon santri");
  const proofColumn = columns.get("Konfirmasi bukti transfer");
  expect(nameColumn).toBeDefined();
  expect(proofColumn).toBeDefined();
  const firstRow = worksheet!.getRow(2);
  const secondRow = worksheet!.getRow(3);
  expect(firstRow.getCell(nameColumn!).value).toBe(formulaLikeName);
  expect(firstRow.getCell(nameColumn!).type).toBe(ExcelJS.ValueType.String);
  expect(firstRow.getCell(proofColumn!).value).toBe("Dikonfirmasi");
  expect(secondRow.getCell(nameColumn!).value).toBe("Ahmad");
  for (const [label, value] of [
    ["Jalur pendaftaran", "Jalur Asatidz dan Karyawan (Askar) Tunas Ilmu"],
    ["Anggota Asatidz/Karyawan Tunas Ilmu", "Bapak"],
    ["Divisi karyawan Bapak", second.askar_divisi_bapak],
  ] as const) {
    const column = columns.get(label);
    expect(column).toBeDefined();
    expect(secondRow.getCell(column!).value).toBe(value);
  }
});
