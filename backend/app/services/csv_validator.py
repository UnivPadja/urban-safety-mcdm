"""Parsing dan validasi awal file CSV observasi sebelum disimpan ke staging."""

from collections import Counter
from dataclasses import dataclass
from datetime import date, datetime
import io
from typing import Any, Sequence

import pandas as pd

from app.services.ahp_engine import CORE_CRITERIA_CODES

# Kolom minimum yang wajib ada pada header file CSV impor observasi.
REQUIRED_CSV_COLUMNS = {
    "segment_code",
    "total_lights",
    "broken_lights",
    "dawn_crime_count",
    "boarding_house_count",
    "inspection_date",
}


@dataclass(frozen=True)
class CSVValidationSummary:
    total_rows: int
    valid_rows: int
    warning_rows: int
    error_rows: int
    rows: list[dict[str, Any]]


# Parser angka bulat yang menerima nilai kosong/NA dan angka desimal bulat seperti "5.0" dari ekspor Excel.
def _parse_int(raw: str) -> tuple[int | None, bool]:
    cleaned = raw.strip()
    if cleaned == "" or cleaned.lower() in {"nan", "null", "none", "na"}:
        return None, True
    try:
        if "." in cleaned:
            as_float = float(cleaned)
            if not as_float.is_integer():
                raise ValueError("Bukan bilangan bulat.")
            return int(as_float), False
        return int(cleaned), False
    except ValueError as exc:
        raise ValueError(f"Nilai '{cleaned}' bukan bilangan bulat valid.") from exc


def _parse_float(raw: str) -> tuple[float | None, bool]:
    cleaned = raw.strip()
    if cleaned == "" or cleaned.lower() in {"nan", "null", "none", "na"}:
        return None, True
    try:
        val = float(cleaned)
    except ValueError as exc:
        raise ValueError(f"Nilai '{cleaned}' bukan angka valid.") from exc
    return val, False


# Dukung format tanggal ISO (YYYY-MM-DD) maupun format lokal Indonesia (DD/MM/YYYY, DD-MM-YYYY).
def _parse_date(raw: str) -> date:
    cleaned = raw.strip()
    if not cleaned:
        raise ValueError("Tanggal inspeksi kosong.")
    for fmt in ("%Y-%m-%d", "%d/%m/%Y", "%d-%m-%Y"):
        try:
            return datetime.strptime(cleaned, fmt).date()
        except ValueError:
            continue
    raise ValueError(f"Format tanggal '{cleaned}' tidak valid (gunakan YYYY-MM-DD).")


def validate_csv_observations(
    csv_bytes: bytes,
    known_segment_codes: set[str],
    reference_date: date,
    expiry_days: int,
    extra_criteria_codes: Sequence[str] | None = None,
) -> CSVValidationSummary:
    """Validasi tiap baris CSV observasi (termasuk kolom kriteria dinamis) dan tandai status VALID/WARNING/ERROR."""
    # Pakai utf-8-sig agar BOM yang sering ditambahkan Excel di awal file CSV ikut dibersihkan.
    try:
        text = csv_bytes.decode("utf-8-sig")
    except UnicodeDecodeError as exc:
        raise ValueError("File CSV harus menggunakan encoding UTF-8.") from exc

    if not text.strip():
        raise ValueError("File CSV kosong.")

    try:
        df = pd.read_csv(io.StringIO(text), dtype=str, keep_default_na=False)
    except Exception as exc:
        raise ValueError(f"Gagal mem-parsing file CSV: {exc}") from exc

    df.columns = [str(col).strip() for col in df.columns]
    missing_cols = REQUIRED_CSV_COLUMNS - set(df.columns)
    if missing_cols:
        missing_list = ", ".join(sorted(missing_cols))
        raise ValueError(f"Kolom wajib CSV tidak ditemukan: {missing_list}.")

    if len(df) == 0:
        raise ValueError("File CSV tidak memiliki baris data.")

    # Gabungkan kriteria dinamis aktif dari AHP dengan kolom tambahan yang ada di file CSV.
    extra_codes: list[str] = []
    if extra_criteria_codes:
        for code in extra_criteria_codes:
            clean_code = str(code).strip().lower()
            if clean_code and clean_code not in CORE_CRITERIA_CODES and clean_code not in extra_codes:
                extra_codes.append(clean_code)
    for col in df.columns:
        low_col = col.lower()
        if col not in REQUIRED_CSV_COLUMNS and low_col not in extra_codes:
            extra_codes.append(low_col)

    col_lookup = {col.lower(): col for col in df.columns}
    normalized_codes = [str(val).strip().upper() for val in df["segment_code"].tolist()]
    code_counts = Counter(code for code in normalized_codes if code)

    validated_rows: list[dict[str, Any]] = []
    valid_count = 0
    warning_count = 0
    error_count = 0

    # Nomor baris mengikuti nomor baris file CSV asli (baris 1 adalah header, data mulai baris 2).
    for idx, row in df.iterrows():
        row_number = int(idx) + 2
        raw_code = str(row["segment_code"]).strip().upper()
        issues: list[dict[str, str]] = []

        if not raw_code:
            issues.append(
                {
                    "code": "MISSING_SEGMENT_CODE",
                    "severity": "ERROR",
                    "message": "Kode segmen (segment_code) wajib diisi.",
                }
            )
        else:
            if code_counts[raw_code] > 1:
                issues.append(
                    {
                        "code": "DUPLICATE_SEGMENT_IN_BATCH",
                        "severity": "ERROR",
                        "message": f"Duplikat segment_code '{raw_code}' ditemukan dalam batch CSV.",
                    }
                )
            if raw_code not in known_segment_codes:
                issues.append(
                    {
                        "code": "UNKNOWN_SEGMENT_CODE",
                        "severity": "ERROR",
                        "message": f"Kode segmen '{raw_code}' belum terdaftar pada master segmen gang.",
                    }
                )

        total_lights: int | None = None
        broken_lights: int | None = None
        dawn_crime_count: int | None = None
        boarding_house_count: int | None = None

        try:
            total_lights, missing_total = _parse_int(str(row["total_lights"]))
            if missing_total:
                issues.append(
                    {
                        "code": "INVALID_LIGHT_LOGIC",
                        "severity": "ERROR",
                        "message": "Nilai total_lights wajib diisi.",
                    }
                )
        except ValueError as exc:
            issues.append(
                {
                    "code": "INVALID_LIGHT_LOGIC",
                    "severity": "ERROR",
                    "message": f"total_lights tidak valid: {exc}",
                }
            )

        try:
            broken_lights, missing_broken = _parse_int(str(row["broken_lights"]))
            if missing_broken:
                issues.append(
                    {
                        "code": "INVALID_LIGHT_LOGIC",
                        "severity": "ERROR",
                        "message": "Nilai broken_lights wajib diisi.",
                    }
                )
        except ValueError as exc:
            issues.append(
                {
                    "code": "INVALID_LIGHT_LOGIC",
                    "severity": "ERROR",
                    "message": f"broken_lights tidak valid: {exc}",
                }
            )

        # Cek konsistensi jumlah lampu terpasang dan lampu mati (non-negatif, broken <= total).
        if total_lights is not None and total_lights < 0:
            issues.append(
                {
                    "code": "INVALID_LIGHT_LOGIC",
                    "severity": "ERROR",
                    "message": "Nilai total_lights tidak boleh negatif.",
                }
            )
        if broken_lights is not None and broken_lights < 0:
            issues.append(
                {
                    "code": "INVALID_LIGHT_LOGIC",
                    "severity": "ERROR",
                    "message": "Nilai broken_lights tidak boleh negatif.",
                }
            )
        if (
            total_lights is not None
            and broken_lights is not None
            and broken_lights > total_lights
        ):
            issues.append(
                {
                    "code": "INVALID_LIGHT_LOGIC",
                    "severity": "ERROR",
                    "message": f"Jumlah lampu mati ({broken_lights}) melebihi total lampu terpasang ({total_lights}).",
                }
            )

        # Data curanmor kosong hanya menjadi WARNING agar baris tetap bisa disimpan ke staging.
        try:
            dawn_crime_count, missing_crime = _parse_int(str(row["dawn_crime_count"]))
            if missing_crime:
                issues.append(
                    {
                        "code": "INCOMPLETE_CRIME_DATA",
                        "severity": "WARNING",
                        "message": "Data rekap curanmor dini hari (dawn_crime_count) kosong; nilai curanmor dianggap 0 saat evaluasi TOPSIS hingga dilengkapi.",
                    }
                )
            elif dawn_crime_count is not None and dawn_crime_count < 0:
                issues.append(
                    {
                        "code": "INCOMPLETE_CRIME_DATA",
                        "severity": "ERROR",
                        "message": "Nilai dawn_crime_count tidak boleh negatif.",
                    }
                )
        except ValueError as exc:
            issues.append(
                {
                    "code": "INCOMPLETE_CRIME_DATA",
                    "severity": "ERROR",
                    "message": f"dawn_crime_count tidak valid: {exc}",
                }
            )

        try:
            boarding_house_count, missing_boarding = _parse_int(
                str(row["boarding_house_count"])
            )
            if missing_boarding:
                issues.append(
                    {
                        "code": "INVALID_BOARDING_COUNT",
                        "severity": "ERROR",
                        "message": "Nilai boarding_house_count wajib diisi.",
                    }
                )
            elif boarding_house_count is not None and boarding_house_count < 0:
                issues.append(
                    {
                        "code": "INVALID_BOARDING_COUNT",
                        "severity": "ERROR",
                        "message": "Nilai boarding_house_count tidak boleh negatif.",
                    }
                )
        except ValueError as exc:
            issues.append(
                {
                    "code": "INVALID_BOARDING_COUNT",
                    "severity": "ERROR",
                    "message": f"boarding_house_count tidak valid: {exc}",
                }
            )

        # Tanggal inspeksi melampaui batas usia (90 hari) diberi WARNING, format salah diberi ERROR.
        parsed_date_str: str | None = None
        try:
            parsed_date = _parse_date(str(row["inspection_date"]))
            parsed_date_str = parsed_date.isoformat()
            age_days = (reference_date - parsed_date).days
            if age_days > expiry_days:
                issues.append(
                    {
                        "code": "EXPIRED_INSPECTION_DATE",
                        "severity": "WARNING",
                        "message": f"Tanggal inspeksi kedaluwarsa ({age_days} hari yang lalu, batas maksimal {expiry_days} hari).",
                    }
                )
        except ValueError as exc:
            issues.append(
                {
                    "code": "INVALID_INSPECTION_DATE",
                    "severity": "ERROR",
                    "message": str(exc),
                }
            )

        # Nilai kriteria dinamis kosong ditandai WARNING agar tetap bisa masuk staging.
        criteria_values: dict[str, float | None] = {}
        for extra_code in extra_codes:
            actual_col = col_lookup.get(extra_code)
            if actual_col is None:
                criteria_values[extra_code] = None
                issues.append(
                    {
                        "code": "INCOMPLETE_CRITERION_DATA",
                        "severity": "WARNING",
                        "message": f"Kolom kriteria dinamis '{extra_code}' tidak ada pada CSV; segmen perlu dilengkapi sebelum evaluasi TOPSIS.",
                    }
                )
                continue
            try:
                parsed_val, is_missing = _parse_float(str(row[actual_col]))
                if is_missing:
                    criteria_values[extra_code] = None
                    issues.append(
                        {
                            "code": "INCOMPLETE_CRITERION_DATA",
                            "severity": "WARNING",
                            "message": f"Nilai kriteria dinamis '{extra_code}' kosong.",
                        }
                    )
                elif parsed_val is not None and parsed_val < 0:
                    criteria_values[extra_code] = parsed_val
                    issues.append(
                        {
                            "code": "INVALID_CRITERION_VALUE",
                            "severity": "ERROR",
                            "message": f"Nilai kriteria '{extra_code}' tidak boleh negatif.",
                        }
                    )
                else:
                    criteria_values[extra_code] = parsed_val
            except ValueError as exc:
                criteria_values[extra_code] = None
                issues.append(
                    {
                        "code": "INVALID_CRITERION_VALUE",
                        "severity": "ERROR",
                        "message": f"Nilai kriteria '{extra_code}' tidak valid: {exc}",
                    }
                )

        # Tentukan status akhir baris berdasarkan tingkat temuan tertinggi: ERROR > WARNING > VALID.
        has_error = any(issue["severity"] == "ERROR" for issue in issues)
        has_warning = any(issue["severity"] == "WARNING" for issue in issues)
        if has_error:
            row_status = "ERROR"
            error_count += 1
        elif has_warning:
            row_status = "WARNING"
            warning_count += 1
        else:
            row_status = "VALID"
            valid_count += 1

        validated_rows.append(
            {
                "row_number": row_number,
                "segment_code": raw_code,
                "total_lights": total_lights,
                "broken_lights": broken_lights,
                "dawn_crime_count": dawn_crime_count,
                "boarding_house_count": boarding_house_count,
                "criteria_values": criteria_values,
                "inspection_date": parsed_date_str,
                "status": row_status,
                "issues": issues,
                "messages": [f"[{issue['code']}] {issue['message']}" for issue in issues],
            }
        )

    return CSVValidationSummary(
        total_rows=len(validated_rows),
        valid_rows=valid_count,
        warning_rows=warning_count,
        error_rows=error_count,
        rows=validated_rows,
    )
