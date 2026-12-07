"""Dependensi autentikasi JWT dan otorisasi peran (RBAC) FastAPI."""

from typing import Callable

from fastapi import Depends, HTTPException, status
from fastapi.security import HTTPAuthorizationCredentials, HTTPBearer
from sqlalchemy import select
from sqlalchemy.orm import Session

from app.core.database import get_db
from app.core.security import decode_access_token
from app.models.models import User, UserRole

# auto_error=False agar endpoint baca publik bisa membedakan akses anonim vs Bearer token.
bearer_scheme = HTTPBearer(auto_error=False)


def _resolve_user_from_token(token: str, db: Session) -> User | None:
    # Terima juga token mock seeder frontend berformat mock-jwt-token-<username>-<timestamp>.
    if token.startswith("mock-jwt-token-"):
        remainder = token.removeprefix("mock-jwt-token-")
        username = remainder.rsplit("-", 1)[0]
        user = db.scalar(select(User).where(User.username == username))
        if user is not None and user.is_active:
            return user
        return None

    # Jalur standar: dekode JWT asli lalu pastikan akun masih aktif di database.
    try:
        payload = decode_access_token(token)
        user_id = int(payload["sub"])
    except (ValueError, KeyError, TypeError):
        return None

    user = db.get(User, user_id)
    if user is None or not user.is_active:
        return None
    return user


def get_current_user(
    credentials: HTTPAuthorizationCredentials | None = Depends(bearer_scheme),
    db: Session = Depends(get_db),
) -> User:
    """Wajibkan Bearer token valid dan kembalikan pengguna aktif, atau tolak dengan 401."""
    if credentials is None or not credentials.credentials:
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Autentikasi diperlukan (Bearer token tidak ditemukan).",
            headers={"WWW-Authenticate": "Bearer"},
        )

    user = _resolve_user_from_token(credentials.credentials, db)
    if user is None:
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Token autentikasi tidak valid atau telah kedaluwarsa.",
            headers={"WWW-Authenticate": "Bearer"},
        )
    return user


def get_optional_user(
    credentials: HTTPAuthorizationCredentials | None = Depends(bearer_scheme),
    db: Session = Depends(get_db),
) -> User | None:
    """Kembalikan pengguna aktif jika Bearer token disertakan, atau None untuk akses baca publik."""
    if credentials is None or not credentials.credentials:
        return None
    return _resolve_user_from_token(credentials.credentials, db)


def require_roles(*allowed_roles: UserRole) -> Callable[[User], User]:
    """Batasi akses endpoint hanya untuk daftar peran RBAC tertentu (tolak dengan 403)."""

    def _role_checker(current_user: User = Depends(get_current_user)) -> User:
        if allowed_roles and current_user.role not in allowed_roles:
            allowed_names = ", ".join(role.value for role in allowed_roles)
            raise HTTPException(
                status_code=status.HTTP_403_FORBIDDEN,
                detail=f"Akses ditolak. Peran yang diizinkan: {allowed_names}.",
            )
        return current_user

    return _role_checker
