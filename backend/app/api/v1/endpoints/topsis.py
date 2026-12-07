"""Modul 5: Endpoint eksekusi siklus pemeringkatan TOPSIS dinamis dan pengambilan hasil."""

from datetime import date
from typing import Literal

from fastapi import APIRouter, Depends, HTTPException, status
from sqlalchemy import select
from sqlalchemy.orm import Session, selectinload

from app.api.deps import get_optional_user, require_roles
from app.core.config import settings
from app.core.database import get_db
from app.models.models import (
    AHPWeightVersion,
    AlleySegment,
    CycleRankingResult,
    CycleStatus,
    EvaluationCycle,
    SegmentObservation,
    User,
    UserRole,
)
from app.schemas.schemas import (
    CycleRankingItemResponse,
    TOPSISCycleCreateRequest,
    TOPSISCycleDetailResponse,
)
from app.services.ahp_engine import resolve_version_criteria
from app.services.topsis_engine import (
    TOPSISInputItem,
    build_observation_criteria_map,
    calculate_topsis,
    evaluate_segment_eligibility,
    get_priority_category,
)

router = APIRouter(prefix="/topsis", tags=["TOPSIS Ranking"])


# Konversi baris hasil siklus ke skema respons, dengan fallback peta nilai 3 kriteria untuk data siklus lama.
def _build_ranking_item(res: CycleRankingResult) -> CycleRankingItemResponse:
    norm_vals = res.normalized_values
    if norm_vals is None and res.is_eligible:
        norm_vals = {
            "broken_lights": res.norm_c1,
            "dawn_crime_count": res.norm_c2,
            "boarding_house_count": res.norm_c3,
        }
    weighted_vals = res.weighted_values
    if weighted_vals is None and res.is_eligible:
        weighted_vals = {
            "broken_lights": res.weighted_c1,
            "dawn_crime_count": res.weighted_c2,
            "boarding_house_count": res.weighted_c3,
        }

    return CycleRankingItemResponse(
        id=res.id,
        segment_id=res.segment_id,
        segment_code=res.segment.segment_code,
        segment_name=res.segment.name,
        corridor=res.segment.corridor,
        is_eligible=res.is_eligible,
        ineligible_reason=res.ineligible_reason,
        snapshot_data=res.snapshot_data,
        norm_c1=res.norm_c1,
        norm_c2=res.norm_c2,
        norm_c3=res.norm_c3,
        weighted_c1=res.weighted_c1,
        weighted_c2=res.weighted_c2,
        weighted_c3=res.weighted_c3,
        normalized_values=norm_vals,
        weighted_values=weighted_vals,
        d_plus=res.d_plus,
        d_minus=res.d_minus,
        preference_score=res.preference_score,
        rank=res.rank,
        priority_category=get_priority_category(res.is_eligible, res.preference_score),
        is_tie_broken=res.is_tie_broken,
    )


def _build_cycle_response(cycle: EvaluationCycle) -> TOPSISCycleDetailResponse:
    eligible = [
        _build_ranking_item(r)
        for r in sorted(
            (item for item in cycle.ranking_results if item.is_eligible),
            key=lambda x: x.rank or 10**9,
        )
    ]
    ineligible = [
        _build_ranking_item(r)
        for r in sorted(
            (item for item in cycle.ranking_results if not item.is_eligible),
            key=lambda x: x.segment.segment_code,
        )
    ]
    return TOPSISCycleDetailResponse(
        cycle_id=cycle.id,
        cycle_name=cycle.cycle_name,
        executed_by=cycle.executed_by,
        ahp_version_id=cycle.ahp_version_id,
        weights_snapshot=cycle.weights_snapshot,
        status=cycle.status,
        created_at=cycle.created_at,
        eligible_count=len(eligible),
        ineligible_count=len(ineligible),
        eligible_results=eligible,
        ineligible_results=ineligible,
    )


@router.post(
    "/cycles",
    response_model=TOPSISCycleDetailResponse,
    status_code=status.HTTP_201_CREATED,
)
def run_topsis_cycle(
    payload: TOPSISCycleCreateRequest,
    db: Session = Depends(get_db),
    current_user: User = Depends(
        require_roles(UserRole.PENANGGUNG_JAWAB_PJU, UserRole.ADMIN)
    ),
) -> TOPSISCycleDetailResponse:
    """Jalankan siklus pemeringkatan TOPSIS baru memakai versi bobot AHP aktif yang konsisten."""
    active_ahp = db.scalar(
        select(AHPWeightVersion)
        .options(selectinload(AHPWeightVersion.criteria))
        .where(
            AHPWeightVersion.is_active.is_(True),
            AHPWeightVersion.is_consistent.is_(True),
        )
    )
    if active_ahp is None:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Belum ada versi bobot AHP yang aktif dan konsisten (CR <= 0.10).",
        )

    criteria_defs = resolve_version_criteria(active_ahp)
    criteria_codes = [c["code"] for c in criteria_defs]
    weights = [float(c["weight"]) for c in criteria_defs]

    # Gunakan arah kriteria dari versi AHP aktif kecuali payload mengirim override criteria_directions.
    if payload.criteria_directions is not None:
        if len(payload.criteria_directions) != len(criteria_defs):
            raise HTTPException(
                status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
                detail=(
                    f"Jumlah criteria_directions ({len(payload.criteria_directions)}) "
                    f"harus sama dengan jumlah kriteria AHP aktif ({len(criteria_defs)})."
                ),
            )
        directions: list[Literal["max", "min"]] = [
            "min" if d == "min" else "max" for d in payload.criteria_directions
        ]
    else:
        directions = [
            "min" if c["direction"] == "min" else "max" for c in criteria_defs
        ]

    segments = db.scalars(
        select(AlleySegment)
        .options(
            selectinload(AlleySegment.observation).selectinload(
                SegmentObservation.criterion_values
            )
        )
        .order_by(AlleySegment.segment_code.asc())
    ).all()
    if not segments:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Belum ada data master segmen gang untuk dievaluasi.",
        )

    today = date.today()
    eligible_inputs: list[TOPSISInputItem] = []
    snapshots_by_segment: dict[int, dict] = {}
    ineligible_records: list[tuple[AlleySegment, str]] = []

    # Evaluasi kelayakan tiap segmen dan simpan snapshot observasi saat siklus dieksekusi untuk jejak audit.
    for seg in segments:
        obs = seg.observation
        is_eligible, reason = evaluate_segment_eligibility(
            segment=seg,
            observation=obs,
            reference_date=today,
            expiry_days=settings.INSPECTION_EXPIRY_DAYS,
            required_criteria_codes=criteria_codes,
        )
        if obs is not None:
            obs_criteria_map = build_observation_criteria_map(obs)
            snapshots_by_segment[seg.id] = {
                "total_lights": obs.total_lights,
                "broken_lights": obs.broken_lights,
                "dawn_crime_count": obs.dawn_crime_count,
                "boarding_house_count": obs.boarding_house_count,
                "criteria_values": obs_criteria_map,
                "inspection_date": obs.inspection_date.isoformat(),
                "data_source": obs.data_source.value,
            }
        else:
            obs_criteria_map = {}
            snapshots_by_segment[seg.id] = {}

        if is_eligible and obs is not None:
            numeric_criteria = {
                code: float(obs_criteria_map[code])
                for code in criteria_codes
                if obs_criteria_map.get(code) is not None
            }
            eligible_inputs.append(
                TOPSISInputItem(
                    segment_id=seg.id,
                    segment_code=seg.segment_code,
                    broken_lights=obs.broken_lights,
                    dawn_crime_count=obs.dawn_crime_count if obs.dawn_crime_count is not None else 0,
                    boarding_house_count=obs.boarding_house_count,
                    criteria_values=numeric_criteria,
                )
            )
        else:
            ineligible_records.append((seg, reason or "Tidak memenuhi syarat kelayakan."))

    if not eligible_inputs:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Tidak ada segmen gang yang memenuhi syarat kelayakan (eligible) untuk pemeringkatan TOPSIS.",
        )

    ranked_items = calculate_topsis(
        items=eligible_inputs,
        weights=weights,
        criteria_directions=directions,
        criteria_codes=criteria_codes,
    )

    # Rekam snapshot bobot AHP pada siklus agar perubahan bobot di masa depan tidak mengubah riwayat siklus ini.
    weights_map = {c["code"]: float(c["weight"]) for c in criteria_defs}
    cycle = EvaluationCycle(
        cycle_name=payload.cycle_name.strip(),
        executed_by=current_user.id,
        ahp_version_id=active_ahp.id,
        weights_snapshot={
            "w_light_damage": active_ahp.w_light_damage,
            "w_dawn_crime": active_ahp.w_dawn_crime,
            "w_boarding_density": active_ahp.w_boarding_density,
            "weights_map": weights_map,
            "criteria": [
                {
                    "code": c["code"],
                    "label": c["label"],
                    "direction": directions[idx],
                    "weight": float(c["weight"]),
                }
                for idx, c in enumerate(criteria_defs)
            ],
            "cr": active_ahp.cr,
            "version_name": active_ahp.version_name,
        },
        status=CycleStatus.RANKED,
    )
    db.add(cycle)
    db.flush()

    for ranked in ranked_items:
        db.add(
            CycleRankingResult(
                cycle_id=cycle.id,
                segment_id=ranked.segment_id,
                is_eligible=True,
                ineligible_reason=None,
                snapshot_data=snapshots_by_segment[ranked.segment_id],
                norm_c1=ranked.norm_c1,
                norm_c2=ranked.norm_c2,
                norm_c3=ranked.norm_c3,
                weighted_c1=ranked.weighted_c1,
                weighted_c2=ranked.weighted_c2,
                weighted_c3=ranked.weighted_c3,
                normalized_values=ranked.normalized_values,
                weighted_values=ranked.weighted_values,
                d_plus=ranked.d_plus,
                d_minus=ranked.d_minus,
                preference_score=ranked.preference_score,
                rank=ranked.rank,
                is_tie_broken=ranked.is_tie_broken,
            )
        )

    # Simpan segmen tidak layak beserta alasannya agar tetap tercatat transparan pada hasil siklus.
    for seg, reason in ineligible_records:
        db.add(
            CycleRankingResult(
                cycle_id=cycle.id,
                segment_id=seg.id,
                is_eligible=False,
                ineligible_reason=reason,
                snapshot_data=snapshots_by_segment[seg.id],
                norm_c1=None,
                norm_c2=None,
                norm_c3=None,
                weighted_c1=None,
                weighted_c2=None,
                weighted_c3=None,
                normalized_values=None,
                weighted_values=None,
                d_plus=None,
                d_minus=None,
                preference_score=None,
                rank=None,
                is_tie_broken=False,
            )
        )

    db.commit()

    loaded_cycle = db.scalar(
        select(EvaluationCycle)
        .options(
            selectinload(EvaluationCycle.ranking_results).selectinload(
                CycleRankingResult.segment
            )
        )
        .where(EvaluationCycle.id == cycle.id)
    )
    assert loaded_cycle is not None
    return _build_cycle_response(loaded_cycle)


@router.get("/cycles/latest", response_model=TOPSISCycleDetailResponse)
def get_latest_topsis_cycle(
    db: Session = Depends(get_db),
    _: User | None = Depends(get_optional_user),
) -> TOPSISCycleDetailResponse:
    """Ambil hasil pemeringkatan dari siklus evaluasi TOPSIS terbaru."""
    cycle = db.scalar(
        select(EvaluationCycle)
        .options(
            selectinload(EvaluationCycle.ranking_results).selectinload(
                CycleRankingResult.segment
            )
        )
        .order_by(EvaluationCycle.created_at.desc(), EvaluationCycle.id.desc())
        .limit(1)
    )
    if cycle is None:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail="Belum ada siklus evaluasi TOPSIS yang pernah dijalankan.",
        )
    return _build_cycle_response(cycle)


@router.get("/cycles/{cycle_id}", response_model=TOPSISCycleDetailResponse)
def get_topsis_cycle_detail(
    cycle_id: int,
    db: Session = Depends(get_db),
    _: User | None = Depends(get_optional_user),
) -> TOPSISCycleDetailResponse:
    """Ambil daftar segmen layak (terurut peringkat) dan segmen tidak layak untuk satu siklus."""
    cycle = db.scalar(
        select(EvaluationCycle)
        .options(
            selectinload(EvaluationCycle.ranking_results).selectinload(
                CycleRankingResult.segment
            )
        )
        .where(EvaluationCycle.id == cycle_id)
    )
    if cycle is None:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail=f"Siklus evaluasi TOPSIS dengan ID {cycle_id} tidak ditemukan.",
        )
    return _build_cycle_response(cycle)
