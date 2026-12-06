"""Konfigurasi aplikasi berbasis variabel lingkungan untuk Supabase PostgreSQL."""

from functools import lru_cache
from pathlib import Path
from typing import List

from pydantic import field_validator
from pydantic_settings import BaseSettings, SettingsConfigDict

BACKEND_DIR = Path(__file__).resolve().parents[2]


class Settings(BaseSettings):
    model_config = SettingsConfigDict(
        env_file=str(BACKEND_DIR / ".env"),
        env_file_encoding="utf-8",
        case_sensitive=True,
        extra="ignore",
    )

    APP_NAME: str = "DSS Prioritas Perbaikan PJU & Mitigasi Kriminalitas Dini Hari Jatinangor"
    APP_VERSION: str = "1.1.0"
    API_V1_PREFIX: str = "/api/v1"
    DEBUG: bool = False

    # Wajib mengarah ke PostgreSQL Supabase; dibaca dari backend/.env.
    DATABASE_URL: str

    # Pengaturan token autentikasi JWT (masa berlaku default 8 jam).
    JWT_SECRET_KEY: str = "dss-jatinangor-dev-secret-key-change-in-production-32chars"
    JWT_ALGORITHM: str = "HS256"
    ACCESS_TOKEN_EXPIRE_MINUTES: int = 480

    # Observasi lebih tua dari batas ini dianggap kedaluwarsa saat filter kelayakan TOPSIS.
    INSPECTION_EXPIRY_DAYS: int = 90

    CORS_ORIGINS: List[str] = [
        "http://localhost:3000",
        "http://127.0.0.1:3000",
    ]

    @field_validator("DATABASE_URL", mode="before")
    @classmethod
    def validate_supabase_database_url(cls, value: str) -> str:
        """Normalisasi skema postgres:// ke psycopg v3 dan tolak koneksi non-PostgreSQL."""
        if not value or not isinstance(value, str):
            raise ValueError("DATABASE_URL wajib diisi dengan koneksi PostgreSQL Supabase.")
        cleaned = value.strip()
        if cleaned.startswith("postgres://"):
            cleaned = cleaned.replace("postgres://", "postgresql+psycopg://", 1)
        elif cleaned.startswith("postgresql://"):
            cleaned = cleaned.replace("postgresql://", "postgresql+psycopg://", 1)
        if not cleaned.startswith("postgresql"):
            raise ValueError(
                "Backend hanya menggunakan database PostgreSQL Supabase (bukan SQLite lokal)."
            )
        return cleaned

    @field_validator("CORS_ORIGINS", mode="before")
    @classmethod
    def parse_cors_origins(cls, value: str | list[str]) -> list[str]:
        """Dukung format CORS_ORIGINS dipisah koma selain array JSON."""
        if isinstance(value, str):
            stripped = value.strip()
            if stripped.startswith("["):
                import json

                return json.loads(stripped)
            return [origin.strip() for origin in stripped.split(",") if origin.strip()]
        return value


# Cache objek Settings agar file .env tidak dibaca berulang kali per request.
@lru_cache
def get_settings() -> Settings:
    return Settings()


settings = get_settings()
