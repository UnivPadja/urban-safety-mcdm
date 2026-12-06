"use client";

import { useState, useEffect, useMemo, useCallback } from "react";
import {
  calculateAHPPreview,
  calculateAHPLocal,
  fetchAHPBootstrap,
  createAHPVersion,
  activateAHPVersion,
  AHPCriterionInput,
  AHPVersionResponse,
  DEFAULT_AHP_CRITERIA,
  DEFAULT_AHP_SEED_MATRIX,
} from "../../lib/api";
import { getClientUser, UserResponse } from "../../lib/auth";

interface CriterionUI {
  id: string;
  name: string;
  description: string;
  direction: "max" | "min";
}

interface CriteriaPair {
  crit1: CriterionUI;
  crit2: CriterionUI;
  key: string;
}

interface ComparisonEntry {
  preferred: string;
  intensity: number;
}

const CORE_DESCRIPTIONS: Record<string, string> = {
  broken_lights: "Jumlah atau proporsi lampu PJU yang mati/rusak di segmen gang",
  dawn_crime_count: "Jumlah insiden kriminalitas pukul 00.00-05.00 WIB",
  boarding_house_count: "Jumlah unit indekos/kost mahasiswa yang terlayani",
  road_width_m: "Lebar akses gang dalam meter (cost: makin sempit makin prioritas)",
};

const INITIAL_CALC = calculateAHPLocal(DEFAULT_AHP_SEED_MATRIX, DEFAULT_AHP_CRITERIA);

function toCriterionUI(
  c: { code: string; label: string; direction?: "max" | "min" },
  customDesc?: string
): CriterionUI {
  return {
    id: c.code,
    name: c.label,
    description:
      customDesc ||
      CORE_DESCRIPTIONS[c.code] ||
      (c.direction === "min"
        ? "Kriteria biaya (cost): semakin kecil nilai semakin diprioritaskan"
        : "Kriteria manfaat (benefit): semakin besar nilai semakin diprioritaskan"),
    direction: c.direction === "min" ? "min" : "max",
  };
}

function matrixToComparisons(
  critList: CriterionUI[],
  matrix: number[][]
): Record<string, ComparisonEntry> {
  const result: Record<string, ComparisonEntry> = {};
  for (let i = 0; i < critList.length; i++) {
    for (let j = i + 1; j < critList.length; j++) {
      const idA = critList[i].id;
      const idB = critList[j].id;
      const key = `${idA}-${idB}`;
      const rawVal = matrix?.[i]?.[j] ?? 1.0;

      if (Math.abs(rawVal - 1.0) < 1e-4) {
        result[key] = { preferred: "equal", intensity: 1 };
      } else if (rawVal > 1.0) {
        const rounded = Math.round(rawVal);
        const intensity =
          Math.abs(rawVal - rounded) < 1e-3
            ? Math.min(9, Math.max(1, rounded))
            : Number(rawVal.toFixed(2));
        result[key] = { preferred: idA, intensity };
      } else {
        const inv = rawVal > 0 ? 1.0 / rawVal : 1.0;
        const rounded = Math.round(inv);
        const intensity =
          Math.abs(inv - rounded) < 1e-3
            ? Math.min(9, Math.max(1, rounded))
            : Number(inv.toFixed(2));
        result[key] = { preferred: idB, intensity };
      }
    }
  }
  return result;
}

function getRatio(preferred: string, intensity: number, item1Id: string): number {
  if (preferred === "equal") return 1.0;
  if (preferred === item1Id) return intensity;
  return 1.0 / intensity;
}

function buildPairwiseMatrix(
  critList: CriterionUI[],
  compMap: Record<string, ComparisonEntry>
): number[][] {
  const n = critList.length;
  const matrix: number[][] = Array.from({ length: n }, () =>
    Array.from({ length: n }, () => 1.0)
  );

  for (let i = 0; i < n; i++) {
    for (let j = i + 1; j < n; j++) {
      const idA = critList[i].id;
      const idB = critList[j].id;
      const key = `${idA}-${idB}`;
      const comp = compMap[key] || { preferred: "equal", intensity: 1 };
      const val = getRatio(comp.preferred, comp.intensity, idA);
      matrix[i][j] = val;
      matrix[j][i] = 1.0 / val;
    }
  }
  return matrix;
}

function slugifyCriterionCode(label: string, existingIds: Set<string>): string {
  let base = label
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "");
  if (!base || !/^[a-z]/.test(base)) {
    base = `kriteria_${base || existingIds.size + 1}`;
  }
  base = base.slice(0, 45);
  let candidate = base;
  let counter = 2;
  while (existingIds.has(candidate)) {
    candidate = `${base.slice(0, 40)}_${counter}`;
    counter++;
  }
  return candidate;
}

const INITIAL_CRITERIA_UI: CriterionUI[] = DEFAULT_AHP_CRITERIA.map((c) =>
  toCriterionUI(c)
);

const INITIAL_COMPARISONS = matrixToComparisons(
  INITIAL_CRITERIA_UI,
  DEFAULT_AHP_SEED_MATRIX
);

export default function AHPPage() {
  const [currentUser, setCurrentUser] = useState<UserResponse | null>(null);

  // Criteria Management
  const [criteria, setCriteria] = useState<CriterionUI[]>(INITIAL_CRITERIA_UI);
  const [showAddModal, setShowAddModal] = useState(false);
  const [newCritName, setNewCritName] = useState("");
  const [newCritCode, setNewCritCode] = useState("");
  const [newCritDirection, setNewCritDirection] = useState<"max" | "min">("max");
  const [newCritDesc, setNewCritDesc] = useState("");

  // Dinamis Pairwise Comparisons (Key: "codeA-codeB")
  const [comparisons, setComparisons] =
    useState<Record<string, ComparisonEntry>>(INITIAL_COMPARISONS);

  // Bobot per kriteria { [code]: weight (0..1) }
  const [criterionWeights, setCriterionWeights] = useState<Record<string, number>>(
    INITIAL_CALC.weights_map
  );

  // Hasil Perhitungan Konsistensi
  const [consistencyState, setConsistencyState] = useState<{
    lambda_max: number;
    ci: number;
    ri: number;
    cr: number;
    is_consistent: boolean;
    pairwise_matrix: number[][];
  }>({
    pairwise_matrix: INITIAL_CALC.pairwise_matrix,
    lambda_max: INITIAL_CALC.lambda_max,
    ci: INITIAL_CALC.ci,
    ri: INITIAL_CALC.ri,
    cr: INITIAL_CALC.cr,
    is_consistent: INITIAL_CALC.is_consistent,
  });

  const [isLoadingInitial, setIsLoadingInitial] = useState(true);
  const [isBackendConnected, setIsBackendConnected] = useState<boolean | null>(null);
  const [calcSource, setCalcSource] = useState<"backend" | "local">("local");
  const [isCalculating, setIsCalculating] = useState(false);
  const [isActivating, setIsActivating] = useState(false);
  const [activatingVersionId, setActivatingVersionId] = useState<number | null>(null);
  const [actionSuccessMsg, setActionSuccessMsg] = useState<string | null>(null);
  const [actionErrorMsg, setActionErrorMsg] = useState<string | null>(null);

  // Active Version & History
  const [versions, setVersions] = useState<AHPVersionResponse[]>([]);
  const [activeVersionName, setActiveVersionName] = useState<string>(
    "Bobot Pakar Awal Jatinangor v1.0"
  );
  const [newVersionName, setNewVersionName] = useState<string>("");

  const canManageAHP =
    currentUser?.role === "PENILAI" || currentUser?.role === "ADMIN";

  const applyVersionToEditor = useCallback((version: AHPVersionResponse) => {
    const versionCriteria =
      version.criteria && version.criteria.length > 0
        ? [...version.criteria]
            .sort((a, b) => a.display_order - b.display_order)
            .map((c) => toCriterionUI(c))
        : DEFAULT_AHP_CRITERIA.map((c) => toCriterionUI(c));

    const matrix =
      version.pairwise_matrix && version.pairwise_matrix.length === versionCriteria.length
        ? version.pairwise_matrix
        : DEFAULT_AHP_SEED_MATRIX;

    const nextWeights: Record<string, number> = {};
    if (version.criteria && version.criteria.length === versionCriteria.length) {
      version.criteria.forEach((c) => {
        nextWeights[c.code] = Number(c.weight);
      });
    } else if (version.weights_map && Object.keys(version.weights_map).length > 0) {
      Object.entries(version.weights_map).forEach(([k, v]) => {
        nextWeights[k] = Number(v);
      });
    } else {
      nextWeights["broken_lights"] = version.w_light_damage;
      nextWeights["dawn_crime_count"] = version.w_dawn_crime;
      nextWeights["boarding_house_count"] = version.w_boarding_density;
    }

    setCriteria(versionCriteria);
    setComparisons(matrixToComparisons(versionCriteria, matrix));
    setCriterionWeights(nextWeights);
    setConsistencyState({
      pairwise_matrix: matrix,
      lambda_max: version.lambda_max,
      ci: version.ci,
      ri: version.ri,
      cr: version.cr,
      is_consistent: version.is_consistent,
    });
  }, []);

  const loadAHPFromBackend = useCallback(async () => {
    setIsLoadingInitial(true);
    try {
      const { versions: fetchedVersions, activeCriteria, fromBackend } =
        await fetchAHPBootstrap();

      setIsBackendConnected(fromBackend);
      setVersions(fetchedVersions);
      setCalcSource(fromBackend ? "backend" : "local");

      const activeVersion =
        fetchedVersions.find((v) => v.is_active) || fetchedVersions[0];

      if (activeVersion) {
        setActiveVersionName(activeVersion.version_name);
        applyVersionToEditor(activeVersion);
        setNewVersionName(`Versi ${fetchedVersions.length + 1}`);
      } else if (activeCriteria?.criteria?.length > 0) {
        const critUI = [...activeCriteria.criteria]
          .sort((a, b) => a.display_order - b.display_order)
          .map((c) => toCriterionUI(c));
        const weightsMap: Record<string, number> = {};
        activeCriteria.criteria.forEach((c) => {
          weightsMap[c.code] = Number(c.weight);
        });
        setActiveVersionName(activeCriteria.version_name);
        setCriteria(critUI);
        setCriterionWeights(weightsMap);
        setComparisons(matrixToComparisons(critUI, DEFAULT_AHP_SEED_MATRIX));
        setConsistencyState((prev) => ({
          ...prev,
          cr: activeCriteria.cr,
          is_consistent: activeCriteria.is_consistent,
        }));
        setNewVersionName("Versi 1");
      }
    } finally {
      setIsLoadingInitial(false);
    }
  }, [applyVersionToEditor]);

  useEffect(() => {
    setCurrentUser(getClientUser());
    loadAHPFromBackend();
  }, [loadAHPFromBackend]);

  // Daftar semua pasangan kriteria unik C(n, 2)
  const criteriaPairs: CriteriaPair[] = useMemo(() => {
    const pairs: CriteriaPair[] = [];
    for (let i = 0; i < criteria.length; i++) {
      for (let j = i + 1; j < criteria.length; j++) {
        pairs.push({
          crit1: criteria[i],
          crit2: criteria[j],
          key: `${criteria[i].id}-${criteria[j].id}`,
        });
      }
    }
    return pairs;
  }, [criteria]);

  // Recalculate instantly using exact backend-matching local math whenever comparisons/criteria change
  function recalculateImmediate(
    nextCriteria: CriterionUI[],
    nextComparisons: Record<string, ComparisonEntry>
  ) {
    const matrix = buildPairwiseMatrix(nextCriteria, nextComparisons);
    const critInputs: AHPCriterionInput[] = nextCriteria.map((c) => ({
      code: c.id,
      label: c.name,
      direction: c.direction,
    }));
    const res = calculateAHPLocal(matrix, critInputs);
    setCriterionWeights(res.weights_map);
    setConsistencyState({
      pairwise_matrix: res.pairwise_matrix,
      lambda_max: res.lambda_max,
      ci: res.ci,
      ri: res.ri,
      cr: res.cr,
      is_consistent: res.is_consistent,
    });
    setCalcSource("local");
  }

  // Tombol "Hitung bobot" -> panggil backend POST /ahp/calculate-preview (fallback lokal identik jika offline/read-only)
  async function handleCalculateFromBackend() {
    setIsCalculating(true);
    setActionErrorMsg(null);
    try {
      const matrix = buildPairwiseMatrix(criteria, comparisons);
      const critInputs: AHPCriterionInput[] = criteria.map((c) => ({
        code: c.id,
        label: c.name,
        direction: c.direction,
      }));
      const res = await calculateAHPPreview(matrix, critInputs);
      setCriterionWeights(res.weights_map);
      setConsistencyState({
        pairwise_matrix: res.pairwise_matrix,
        lambda_max: res.lambda_max,
        ci: res.ci,
        ri: res.ri,
        cr: res.cr,
        is_consistent: res.is_consistent,
      });
      setCalcSource(res.source === "backend" ? "backend" : "local");
    } catch (err: any) {
      setActionErrorMsg(err?.message || "Gagal menghitung bobot AHP.");
    } finally {
      setIsCalculating(false);
    }
  }

  function handleAddCriterion(e: React.FormEvent) {
    e.preventDefault();
    if (!newCritName.trim()) return;
    if (criteria.length >= 15) {
      setActionErrorMsg("Maksimal 15 kriteria didukung oleh sistem AHP.");
      return;
    }

    const existingIds = new Set(criteria.map((c) => c.id));
    const sanitizedManualCode = newCritCode
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9_]/g, "_");
    const newId =
      sanitizedManualCode &&
      /^[a-z][a-z0-9_]*$/.test(sanitizedManualCode) &&
      !existingIds.has(sanitizedManualCode)
        ? sanitizedManualCode
        : slugifyCriterionCode(newCritName, existingIds);

    const newCrit = toCriterionUI(
      {
        code: newId,
        label: newCritName.trim(),
        direction: newCritDirection,
      },
      newCritDesc.trim() || undefined
    );

    const nextCriteria = [...criteria, newCrit];
    const nextComparisons: Record<string, ComparisonEntry> = { ...comparisons };
    criteria.forEach((c) => {
      nextComparisons[`${c.id}-${newId}`] = { preferred: "equal", intensity: 1 };
    });

    setCriteria(nextCriteria);
    setComparisons(nextComparisons);
    recalculateImmediate(nextCriteria, nextComparisons);

    setActionSuccessMsg(
      `Kriteria "${newCrit.name}" (${newId}) ditambahkan. Sesuaikan perbandingan lalu aktifkan bobot untuk menyimpan ke backend.`
    );
    setNewCritName("");
    setNewCritCode("");
    setNewCritDirection("max");
    setNewCritDesc("");
    setShowAddModal(false);
    setTimeout(() => setActionSuccessMsg(null), 5000);
  }

  function handleRemoveCustomCriterion(critId: string) {
    if (criteria.length <= 2) {
      setActionErrorMsg("Minimal harus terdapat 2 kriteria untuk perbandingan AHP.");
      return;
    }
    const nextCriteria = criteria.filter((c) => c.id !== critId);
    const nextComparisons: Record<string, ComparisonEntry> = {};
    for (let i = 0; i < nextCriteria.length; i++) {
      for (let j = i + 1; j < nextCriteria.length; j++) {
        const key = `${nextCriteria[i].id}-${nextCriteria[j].id}`;
        nextComparisons[key] = comparisons[key] || { preferred: "equal", intensity: 1 };
      }
    }
    setCriteria(nextCriteria);
    setComparisons(nextComparisons);
    recalculateImmediate(nextCriteria, nextComparisons);
  }

  function handleComparisonChange(
    key: string,
    field: "preferred" | "intensity",
    val: string | number
  ) {
    const current = comparisons[key] || { preferred: "equal", intensity: 1 };
    const nextComparisons = {
      ...comparisons,
      [key]: {
        ...current,
        [field]: val,
      },
    };
    setComparisons(nextComparisons);
    recalculateImmediate(criteria, nextComparisons);
  }

  // Toggle Contoh Inkonsisten (AHP Perlu Direvisi)
  function handleToggleInconsistent() {
    if (criteria.length < 3) return;
    const id1 = criteria[0].id;
    const id2 = criteria[1].id;
    const id3 = criteria[2].id;
    const nextComparisons: Record<string, ComparisonEntry> = {
      ...comparisons,
      [`${id1}-${id2}`]: { preferred: id1, intensity: 5 },
      [`${id1}-${id3}`]: { preferred: id3, intensity: 5 },
      [`${id2}-${id3}`]: { preferred: id2, intensity: 4 },
    };
    setComparisons(nextComparisons);
    recalculateImmediate(criteria, nextComparisons);
  }

  // Reset ke Rekomendasi Konsisten (sesuai seed backend)
  function handleResetConsistent() {
    if (criteria.length < 3) return;
    const id1 = criteria[0].id;
    const id2 = criteria[1].id;
    const id3 = criteria[2].id;
    const nextComparisons: Record<string, ComparisonEntry> = {
      ...comparisons,
      [`${id1}-${id2}`]: { preferred: id2, intensity: 2 },
      [`${id1}-${id3}`]: { preferred: id1, intensity: 2 },
      [`${id2}-${id3}`]: { preferred: id2, intensity: 3 },
    };
    setComparisons(nextComparisons);
    recalculateImmediate(criteria, nextComparisons);
  }

  // Handler Tombol "Aktifkan bobot" -> simpan & aktifkan ke backend (mendukung 1..15 kriteria dinamis)
  async function handleActivateWeight() {
    if (!consistencyState.is_consistent) {
      setActionErrorMsg(
        "Bobot tidak konsisten (CR > 0,10) tidak dapat diaktifkan. Harap sesuaikan perbandingan terlebih dahulu."
      );
      return;
    }

    setIsActivating(true);
    setActionSuccessMsg(null);
    setActionErrorMsg(null);

    const versionLabel =
      newVersionName.trim() || `Versi ${versions.length + 1}`;
    const matrix = buildPairwiseMatrix(criteria, comparisons);
    const critInputs: AHPCriterionInput[] = criteria.map((c) => ({
      code: c.id,
      label: c.name,
      direction: c.direction,
    }));

    try {
      const created = await createAHPVersion({
        pairwise_matrix: matrix,
        criteria: critInputs,
        version_name: versionLabel,
        activate_immediately: true,
      });
      setActiveVersionName(created.version_name);
      setActionSuccessMsg(
        `Bobot "${created.version_name}" (${criteria.length} kriteria, CR ${formatCR(created.cr)}) berhasil disimpan & diaktifkan di backend!`
      );
      await loadAHPFromBackend();
    } catch (err: any) {
      setActionErrorMsg(
        err?.message ||
          "Gagal menyimpan & mengaktifkan bobot ke backend. Pastikan backend aktif dan Anda login sebagai Penilai atau Admin."
      );
    } finally {
      setIsActivating(false);
    }
  }

  async function handleActivateExistingVersion(version: AHPVersionResponse) {
    setActivatingVersionId(version.id);
    setActionSuccessMsg(null);
    setActionErrorMsg(null);
    try {
      const activated = await activateAHPVersion(version.id);
      setActionSuccessMsg(
        `Versi "${activated.version_name}" berhasil diaktifkan kembali.`
      );
      await loadAHPFromBackend();
    } catch (err: any) {
      setActionErrorMsg(
        err?.message || "Gagal mengaktifkan versi bobot AHP dari backend."
      );
    } finally {
      setActivatingVersionId(null);
    }
  }

  // Format angka desimal dengan koma sesuai format Indonesia (contoh: 29,7% dan 0,008)
  function formatPercent(val: number): string {
    return (val * 100).toFixed(1).replace(".", ",") + "%";
  }

  function formatCR(val: number): string {
    return val.toFixed(3).replace(".", ",");
  }

  const coreCodes = new Set(["broken_lights", "dawn_crime_count", "boarding_house_count"]);

  return (
    <div className="p-8 bg-[#F7F8F5] min-h-full">
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 mb-7">
        <div>
          <h1 className="text-3xl font-bold tracking-tight text-zinc-900 leading-tight">
            Pembobotan AHP
          </h1>
          <p className="text-sm text-zinc-500 mt-1">
            Bandingkan kriteria untuk menentukan bobot prioritas perbaikan.
          </p>
        </div>
        <div className="flex items-center gap-3">
          {canManageAHP && (
            <button
              onClick={() => setShowAddModal(true)}
              className="px-4 py-2 rounded-xl bg-[#1a5b3e] hover:bg-[#154932] text-white text-xs font-medium transition flex items-center gap-1.5 shadow-xs cursor-pointer"
            >
              <span className="text-sm font-semibold">+</span>
              <span>Tambah kriteria</span>
            </button>
          )}
        </div>
      </div>

      {actionSuccessMsg && (
        <div className="mb-6 p-4 rounded-xl bg-emerald-50 border border-emerald-200 text-emerald-800 text-xs flex items-center gap-2 animate-in fade-in">
          <svg className="w-4 h-4 text-emerald-600 shrink-0" fill="none" viewBox="0 0 24 24" stroke="currentColor">
            <path strokeLinecap="round" strokeLinejoin="round" strokeWidth="2" d="M5 13l4 4L19 7" />
          </svg>
          <span className="font-medium">{actionSuccessMsg}</span>
        </div>
      )}

      {actionErrorMsg && (
        <div className="mb-6 p-4 rounded-xl bg-red-50 border border-red-200 text-red-700 text-xs flex items-center gap-2 animate-in fade-in">
          <svg className="w-4 h-4 text-red-600 shrink-0" fill="none" viewBox="0 0 24 24" stroke="currentColor">
            <path strokeLinecap="round" strokeLinejoin="round" strokeWidth="2" d="M12 8v4m0 4h.01M21 12a9 9 0 11-18 0 9 9 0 0118 0z" />
          </svg>
          <span className="font-medium">{actionErrorMsg}</span>
        </div>
      )}

      <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 items-start">
        <div className="lg:col-span-7 bg-white rounded-2xl border border-zinc-200/80 p-6 shadow-2xs space-y-6">
          <div className="flex items-start justify-between gap-3">
            <div>
              <h2 className="text-base font-bold text-zinc-900">
                Perbandingan berpasangan
              </h2>
              <p className="text-xs text-zinc-400 mt-0.5">
                Skala Saaty 1–9 · 1 sama penting, 9 mutlak lebih penting.
              </p>
            </div>
            {isLoadingInitial && (
              <span className="text-[11px] text-zinc-400">Memuat dari backend...</span>
            )}
          </div>

          <div className="space-y-4 pt-2">
            {criteriaPairs.map((pair) => {
              const comp = comparisons[pair.key] || {
                preferred: "equal",
                intensity: 1,
              };
              const standardOptions = [1, 2, 3, 4, 5, 6, 7, 8, 9];
              const hasCustomIntensity = comp.preferred !== "equal" && !standardOptions.includes(comp.intensity);

              return (
                <div
                  key={pair.key}
                  className="grid grid-cols-1 sm:grid-cols-12 gap-3 items-center pb-4 border-b border-zinc-100 last:border-b-0"
                >
                  <div className="sm:col-span-5">
                    <p className="text-sm font-bold text-zinc-900 leading-tight">
                      {pair.crit1.name}
                    </p>
                    <p className="text-xs text-zinc-400 mt-0.5">
                      dibanding {pair.crit2.name}
                    </p>
                  </div>

                  <div className="sm:col-span-4">
                    <label className="block text-[11px] font-medium text-zinc-600 mb-1">
                      Lebih penting
                    </label>
                    <select
                      value={comp.preferred}
                      onChange={(e) =>
                        handleComparisonChange(pair.key, "preferred", e.target.value)
                      }
                      className="w-full px-3 py-2 text-xs rounded-xl border border-zinc-200 bg-white text-zinc-900 focus:outline-none focus:ring-1 focus:ring-[#1a5b3e] cursor-pointer truncate"
                    >
                      <option value={pair.crit1.id}>{pair.crit1.name}</option>
                      <option value={pair.crit2.id}>{pair.crit2.name}</option>
                      <option value="equal">Sama penting</option>
                    </select>
                  </div>

                  <div className="sm:col-span-3">
                    <label className="block text-[11px] font-medium text-zinc-600 mb-1">
                      Intensitas
                    </label>
                    <select
                      disabled={comp.preferred === "equal"}
                      value={comp.intensity}
                      onChange={(e) =>
                        handleComparisonChange(
                          pair.key,
                          "intensity",
                          parseFloat(e.target.value)
                        )
                      }
                      className="w-full px-3 py-2 text-xs rounded-xl border border-zinc-200 bg-white text-zinc-900 focus:outline-none focus:ring-1 focus:ring-[#1a5b3e] disabled:bg-zinc-100 disabled:text-zinc-400 cursor-pointer"
                    >
                      {hasCustomIntensity && (
                        <option value={comp.intensity}>{comp.intensity}</option>
                      )}
                      {standardOptions.map((num) => (
                        <option key={num} value={num}>
                          {num}
                        </option>
                      ))}
                    </select>
                  </div>
                </div>
              );
            })}
          </div>

          <div className="pt-4 border-t border-zinc-100 flex flex-wrap items-center justify-end gap-3">
            {consistencyState.is_consistent ? (
              <button
                type="button"
                onClick={handleToggleInconsistent}
                className="px-4 py-2 rounded-xl border border-zinc-200 hover:bg-zinc-50 text-xs font-medium text-zinc-700 transition cursor-pointer shadow-2xs"
              >
                Lihat contoh tidak konsisten
              </button>
            ) : (
              <button
                type="button"
                onClick={handleResetConsistent}
                className="px-4 py-2 rounded-xl border border-emerald-300 bg-emerald-50 hover:bg-emerald-100 text-xs font-semibold text-[#1a5b3e] transition cursor-pointer"
              >
                Kembalikan ke konsisten
              </button>
            )}

            <button
              type="button"
              onClick={handleCalculateFromBackend}
              disabled={isCalculating}
              className="px-5 py-2 rounded-xl bg-[#1a5b3e] hover:bg-[#154932] text-white text-xs font-medium transition shadow-xs cursor-pointer flex items-center gap-1.5 disabled:opacity-60"
            >
              {isCalculating ? "Menghitung..." : "Hitung bobot"}
            </button>
          </div>
        </div>

        {/* KARTU KANAN: BOBOT KRITERIA & KONSISTENSI */}
        <div className="lg:col-span-5 bg-white rounded-2xl border border-zinc-200/80 p-6 shadow-2xs space-y-6">
          <div className="flex items-start justify-between gap-2">
            <div>
              <h2 className="text-base font-bold text-zinc-900">Bobot kriteria</h2>
              <p className="text-xs text-zinc-400 mt-0.5">
                Bobot digunakan oleh pemeringkatan TOPSIS ({criteria.length} kriteria).
              </p>
            </div>
          </div>

          <div className="space-y-6">
            <div className="space-y-4">
              {criteria.map((c, idx) => {
                const w = criterionWeights[c.id] || 0;
                return (
                  <div key={c.id}>
                    <div className="flex justify-between text-xs mb-1.5 font-medium text-zinc-800">
                      <span>C{idx + 1}: {c.name}</span>
                      <span className="font-bold text-zinc-900">
                        {formatPercent(w)}
                      </span>
                    </div>
                    <div className="w-full h-2 rounded-full bg-zinc-100 overflow-hidden">
                      <div
                        className="h-full bg-[#1a5b3e] transition-all duration-300 rounded-full"
                        style={{ width: `${Math.min(w * 100, 100)}%` }}
                      />
                    </div>
                  </div>
                );
              })}
            </div>

            {/* Status Konsistensi (Konsisten vs AHP Perlu Direvisi) */}
            {consistencyState.is_consistent ? (
              <div className="p-4 rounded-xl bg-[#edf4f0] border border-[#d2e4d9] text-xs space-y-0.5">
                <div className="flex items-center gap-1.5 font-bold text-[#1a5b3e]">
                  <svg className="w-4 h-4 text-[#1a5b3e]" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                    <path strokeLinecap="round" strokeLinejoin="round" strokeWidth="2.5" d="M5 13l4 4L19 7" />
                  </svg>
                  <span>Konsisten · CR {formatCR(consistencyState.cr)}</span>
                </div>
                <p className="text-[11px] text-zinc-500 pl-5.5">
                  Batas rasio konsistensi 0,10 · λmax{" "}
                  {consistencyState.lambda_max.toFixed(3).replace(".", ",")}
                </p>
              </div>
            ) : (
              /* STATE AHP PERLU DIREVISI */
              <div className="p-4 rounded-xl bg-amber-50 border border-amber-300 text-xs space-y-1.5 animate-in fade-in">
                <div className="flex items-center gap-1.5 font-bold text-amber-800">
                  <svg className="w-4 h-4 text-amber-600 shrink-0" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                    <path strokeLinecap="round" strokeLinejoin="round" strokeWidth="2" d="M12 9v2m0 4h.01m-6.938 4h13.856c1.54 0 2.502-1.667 1.732-3L13.732 4c-.77-1.333-2.694-1.333-3.464 0L3.34 16c-.77 1.333.192 3 1.732 3z" />
                  </svg>
                  <span>Tidak konsisten · CR {formatCR(consistencyState.cr)}</span>
                </div>
                <p className="text-[11px] text-amber-700 pl-5.5">
                  Perlu direvisi. Batas rasio konsistensi 0,10.
                </p>
                <p className="text-[11px] text-amber-900 bg-amber-100/60 p-2 rounded-lg mt-1">
                  <strong>Rekomendasi revisi:</strong> Terdapat inkonsistensi transitif
                  antar kriteria. Sesuaikan perbandingan agar kepentingan kriteria
                  berurutan secara logis.
                </p>
              </div>
            )}

            {/* Kriteria Aktif Badge / Info */}
            <div className="pt-2">
              <p className="text-[11px] font-semibold text-zinc-500 uppercase tracking-wider mb-2">
                Daftar Kriteria Terdaftar ({criteria.length})
              </p>
              <div className="space-y-1.5">
                {criteria.map((c, idx) => (
                  <div
                    key={c.id}
                    className="flex items-center justify-between gap-2 p-2.5 rounded-xl bg-zinc-50 border border-zinc-100 text-xs"
                  >
                    <div className="min-w-0">
                      <div className="flex items-center gap-1.5">
                        <span className="font-semibold text-zinc-800 truncate">
                          C{idx + 1}: {c.name}
                        </span>
                        <span className="text-[10px] font-mono text-zinc-400">
                          ({c.id} · {c.direction})
                        </span>
                      </div>
                      <p className="text-[11px] text-zinc-400 mt-0.5">{c.description}</p>
                    </div>
                    <div className="flex items-center gap-1.5 shrink-0">
                      <span className="text-[10px] px-2 py-0.5 bg-zinc-200/60 rounded text-zinc-600 font-medium">
                        Aktif
                      </span>
                      {canManageAHP && !coreCodes.has(c.id) && (
                        <button type="button" onClick={() => handleRemoveCustomCriterion(c.id)} title="Hapus kriteria tambahan" className="text-[10px] px-1.5 py-0.5 rounded bg-red-50 text-red-600 hover:bg-red-100 transition cursor-pointer">
                          Hapus
                        </button>
                      )}
                    </div>
                  </div>
                ))}
              </div>
            </div>

            {/* Tombol Utama: Aktifkan bobot */}
            <div>
              <button
                type="button"
                onClick={handleActivateWeight}
                disabled={!consistencyState.is_consistent || isActivating}
                className="w-full py-2.5 rounded-xl bg-[#1a5b3e] hover:bg-[#154932] text-white text-xs font-semibold transition shadow-xs cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed flex items-center justify-center gap-2"
              >
                  {isActivating ? (
                    <>
                      <svg className="animate-spin h-3.5 w-3.5 text-white" fill="none" viewBox="0 0 24 24">
                        <circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4" />
                        <path className="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4zm2 5.291A7.962 7.962 0 014 12H0c0 3.042 1.135 5.824 3 7.938l3-2.647z" />
                      </svg>
                      <span>Mengaktifkan...</span>
                    </>
                  ) : (
                    <span>Aktifkan bobot</span>
                  )}
                </button>
              </div>
            </div>
        </div>
      </div>

      {/* Modal Tambah Kriteria Baru */}
      {showAddModal && canManageAHP && (
        <div className="fixed inset-0 z-50 bg-black/40 backdrop-blur-xs flex items-center justify-center p-4">
          <div className="bg-white rounded-2xl border border-zinc-200 shadow-xl max-w-md w-full p-6 animate-in fade-in zoom-in-95">
            <div className="flex items-center justify-between mb-4">
              <div>
                <h3 className="text-base font-bold text-zinc-900">
                  Tambah Kriteria Baru
                </h3>
                <p className="text-xs text-zinc-400 mt-0.5">
                  Tambahkan parameter kriteria baru untuk penilaian prioritas AHP.
                </p>
              </div>
              <button
                onClick={() => setShowAddModal(false)}
                className="text-zinc-400 hover:text-zinc-600 text-lg font-bold p-1"
              >
                &times;
              </button>
            </div>

            <form onSubmit={handleAddCriterion} className="space-y-4">
              <div>
                <label className="block text-xs font-semibold text-zinc-700 mb-1.5">
                  Nama Kriteria <span className="text-red-500">*</span>
                </label>
                <input
                  type="text"
                  required
                  placeholder="Contoh: Lebar Gang (m)"
                  value={newCritName}
                  onChange={(e) => setNewCritName(e.target.value)}
                  className="w-full px-3.5 py-2 text-xs rounded-xl border border-zinc-200 bg-white text-zinc-900 focus:outline-none focus:ring-1 focus:ring-[#1a5b3e]"
                />
              </div>

              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="block text-xs font-semibold text-zinc-700 mb-1.5">Kode Kriteria</label>
                  <input type="text" placeholder="otomatis (mis. road_width_m)" value={newCritCode} onChange={(e) => setNewCritCode(e.target.value)} className="w-full px-3 py-2 text-xs font-mono rounded-xl border border-zinc-200 bg-white text-zinc-900 focus:outline-none focus:ring-1 focus:ring-[#1a5b3e]"/>
                </div>
                <div>
                  <label className="block text-xs font-semibold text-zinc-700 mb-1.5">Arah TOPSIS</label>
                  <select value={newCritDirection} onChange={(e) => setNewCritDirection(e.target.value === "min" ? "min" : "max")} className="w-full px-3 py-2 text-xs rounded-xl border border-zinc-200 bg-white text-zinc-900 focus:outline-none focus:ring-1 focus:ring-[#1a5b3e]">
                    <option value="max">Benefit (max)</option>
                    <option value="min">Cost (min)</option>
                  </select>
                </div>
              </div>

              <div>
                <label className="block text-xs font-semibold text-zinc-700 mb-1.5">
                  Deskripsi / Keterangan
                </label>
                <textarea
                  rows={3}
                  placeholder="Penjelasan kriteria dan indikator pengukurannya"
                  value={newCritDesc}
                  onChange={(e) => setNewCritDesc(e.target.value)}
                  className="w-full px-3.5 py-2 text-xs rounded-xl border border-zinc-200 bg-white text-zinc-900 focus:outline-none focus:ring-1 focus:ring-[#1a5b3e] resize-none"
                />
              </div>

              <div className="pt-2 flex items-center justify-end gap-2">
                <button
                  type="button"
                  onClick={() => setShowAddModal(false)}
                  className="px-4 py-2 rounded-xl border border-zinc-200 text-zinc-600 text-xs font-medium hover:bg-zinc-50 transition"
                >
                  Batal
                </button>
                <button
                  type="submit"
                  className="px-4 py-2 rounded-xl bg-[#1a5b3e] hover:bg-[#154932] text-white text-xs font-semibold transition shadow-xs"
                >
                  Simpan Kriteria
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  );
}