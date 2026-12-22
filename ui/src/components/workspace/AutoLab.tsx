// SPDX-License-Identifier: AGPL-3.0-only
import { verifyBridge } from '../../lib/bridgeBench.ts';
import { verifyAddress, verifyRelease } from '../../lib/i2cBench.ts';
import { verifyBus } from '../../lib/busFunctional.ts';
import { verifyAdvanced } from '../../lib/advancedModes.ts';
import { verifyBurst } from '../../lib/ddrWindow.ts';
import { bootProbe, type BootReport } from '../../lib/bootProbe.ts';
import { temperatureTemplate, compareTemperature } from '../../lib/temperatureEvidence.ts';
import { driftTemplate, compareDrift } from '../../lib/drift.ts';
import { assessSignoff, type Signoff } from '../../lib/signoff.ts';
import { verifyDeviceDomains, type DeviceDomain } from '../../lib/deviceDomain.ts';
import { qualifyModels, type Evidence } from '../../lib/modelProof.ts';
import { verifyDisplay } from '../../lib/displayBench.ts';
import { checkOring } from '../../lib/oringBench.ts';
import { verifyMic } from '../../lib/micBench.ts';
import { probeLevels } from '../../lib/probeBench.ts';
import { verifyPixel } from '../../lib/pixelBench.ts';
import { checkThermal } from '../../lib/thermalBench.ts';
import { verifyNand } from '../../lib/nandBench.ts';
import { checkDdr } from '../../lib/ddrWindow.ts';
import { verifyPoweredSPI } from '../../lib/poweredSPI.ts';
import { boardBalance, boardPeaks } from '../../lib/boardPower.ts';
import { verifyTruthTable } from '../../lib/functionalBench.ts';
import { stressCases, stressRange } from '../../lib/stressCases.ts';
import { useState, useMemo, useEffect, useRef } from 'react';
import { createPortal } from 'react-dom';
import type { UniversalGraph } from '../../lib/universalGraph.ts';
import type { LocalLibrary } from '../../lib/boardModels.ts';
import { planSimulation, coverage, solveJob, type SimulationJob } from '../../lib/universalSimulation.ts';
import type { Plot } from '../../lib/spice.ts';
import type { ViewerMarkerItem } from './EasyEdaViewerFrame.tsx';
import { measureStep } from '../../lib/stepMetrics.ts';
import { Scope, fmt } from './CircuitScope.tsx';
import {
  buildBalanceTriColumns,
  classifyModuleRunStatus,
  classifyRunError,
  formatNumberCompact,
  normalizeRigorState,
  rigorBadgeClass,
  rigorStateLabel,
  summarizeAutoLabHeader,
  summarizeSignoffTrack,
  type RigorState,
} from './autoLabDisplay.ts';
const field =
  'rounded border border-[var(--border-subtle)] bg-[var(--bg-panel)] px-2 py-1 disabled:opacity-50';
function RigorBadge({ state, label }: { state: RigorState; label?: string }) {
  return (
    <span
      className={`inline-flex shrink-0 items-center rounded border px-1.5 py-[0.5px] font-mono text-[10px] font-semibold leading-tight tracking-wide ${rigorBadgeClass(state)}`}
    >
      {label ?? rigorStateLabel(state)}
    </span>
  );
}
type Run = { job: SimulationJob; plot?: Plot; error?: string };
function download(name: string, data: string) {
  const link = document.createElement('a');
  link.href = URL.createObjectURL(new Blob([data], { type: 'text/plain;charset=utf-8' }));
  link.download = name;
  link.click();
  setTimeout(() => URL.revokeObjectURL(link.href), 5000);
}
function exportData(p: Plot, mode: string) {
  const header = [mode, ...p.traces.map((t) => t.name + ' [' + t.unit + ']')].map(
    (n) => '"' + n.replaceAll('"', '""') + '"',
  );
  download(
    'simulation.csv',
    [
      header.join(','),
      ...p.x.map((x, i) => [x, ...p.traces.map((t) => t.y[i])].join(',')),
      ...(!p.x.length ? [['op', ...p.traces.map((t) => t.y[0])].join(',')] : []),
    ].join('\r\n'),
  );
}
export function AutoLab({
  graph,
  library,
  focus,
  setOverlay,
  host,
  manual,
}: {
  graph: UniversalGraph;
  library: LocalLibrary;
  focus: string;
  setOverlay: (m: ViewerMarkerItem[]) => void;
  host: HTMLDivElement | null;
  manual: (ids: string[]) => void;
}) {
  const [faultNet, setFaultNet] = useState('');
  const [sweep, setSweep] = useState('');
  const [current, A] = useState('');
  const [voltage, V] = useState(''),
    [domain, setDomain] = useState(''),
    [load, L] = useState('');
  const plan = useMemo(
    () =>
      planSimulation(graph, {
        faultNet,
        sweepA: sweep ? Number(sweep) : undefined,
        currentA: current ? Number(current) : undefined,
        voltage: voltage ? Number(voltage) : undefined,
        domainOhms: domain ? Number(domain) : undefined,
        loadOhms: load ? Number(load) : undefined,
        library,
      }),
    [graph, library, voltage, load, domain, current, sweep, faultNet],
  );
  const [id, pick] = useState(''),
    [mode, selectMode] = useState(''),
    [cursor, setCursor] = useState(0);
  const [runs, save] = useState<Run[]>([]),
    [progress, setProgress] = useState('');
  const ctrl = useRef<AbortController | null>(null);
  const [busy, setBusy] = useState(false);
  const [search, filter] = useState('');
  const mod = graph.modules.find((m) => m.id === (id || plan.jobs[0]?.moduleId)) ?? graph.modules[0];
  const jobs = plan.jobs.filter((j) => j.moduleId === mod?.id);
  const base =
    jobs.find((j) => (j.scenario ?? j.mode) === mode) ?? jobs.find((j) => j.mode === 'tran') ?? jobs[0];
  const variants = useMemo(() => (base ? stressCases(base) : []), [base]);
  const [variant, pickVariant] = useState<SimulationJob>();
  const job = variant && variants.includes(variant) ? variant : base;
  const result = runs.find(
    (r) => r.job.moduleId === job?.moduleId && r.job.mode === job?.mode && r.job.netlist === job?.netlist,
  );
  const [channel, setChannel] = useState('');
  const plot = useMemo(() => {
    const raw = result?.plot;
    if (!raw || !job) return;
    const labels = new Map<string, string>();
    for (const [net, n] of Object.entries(job.nodes)) labels.set('v(' + n + ')', 'V(' + net + ')');
    if (job.probe === 'v(diff)') labels.set(job.probe, 'V(差分)');
    const power: Plot['traces'] = [];
    for (const ref of job.refs) {
      const key = 'i(@' + job.devices[ref] + '[i])';
      labels.set(key, 'I(' + ref + ')');
      const current = raw.traces.find((t) => t.name === key && t.unit === 'A');
      const part = graph.parts.find((p) => p.id === ref);
      if (!current || !part || !['R', 'L', 'C', 'Boundary'].includes(part.kind) || part.nodes.length !== 2)
        continue;
      const [a, b] = part.nodes.map((n) => job.nodes[n]);
      const v = (n: string) => raw.traces.find((t) => t.name === 'v(' + n + ')' && t.unit === 'V')?.y;
      const va = v(a),
        vb = v(b);
      if ((a !== '0' && !va) || (b !== '0' && !vb)) continue;
      power.push({
        name: 'P(' + ref + ')',
        unit: 'W',
        y: current.y.map((amp, k) => amp * ((va?.[k] ?? 0) - (vb?.[k] ?? 0))),
      });
    }
    return {
      ...raw,
      traces: [
        ...raw.traces.map((t) => ({
          ...t,
          name:
            labels.get(t.name) ??
            (t.name.startsWith('∠') ? '∠' + (labels.get(t.name.slice(1)) ?? t.name.slice(1)) : t.name),
        })),
        ...power,
      ],
    };
  }, [result, job, graph]);
  const step = useMemo(
    () => (plot && job ? measureStep(result!.plot!, job) : undefined),
    [plot, job, result],
  );
  const probe =
    plot?.traces.find((t) => t.name === channel) ??
    plot?.traces[result?.plot?.traces.findIndex((t) => t.name === job.probe) ?? -1];
  const i = Math.min(cursor, Math.max(0, (plot?.x.length ?? 1) - 1));
  const success = useMemo(() => runs.filter((r) => !r.error).map((r) => r.job), [runs]);
  const byId = useMemo(() => new Map(graph.modules.map((m) => [m.id, m])), [graph]);
  const readingRefs = useMemo(() => new Set(job?.refs ?? []), [job]);
  const overlayRefs = useMemo(
    () => Array.from(new Set([...(mod?.refs ?? []), ...(job?.refs ?? [])])),
    [mod, job],
  );
  const [proof, setProof] = useState<{
    owner: typeof plan;
    rows: Evidence[];
    stress: DeviceDomain[];
    life: Signoff[];
  }>();
  const [temperature, setTemperature] = useState<{ owner: typeof proof; message: string; data?: string }>();
  const [drift, setDrift] = useState<{ owner: typeof proof; message: string; data?: string }>();
  const verified = proof?.owner === plan ? proof.rows : undefined;
  const metrics = useMemo(
    () => coverage(graph, plan, success, runs.length, verified),
    [graph, plan, success, runs.length, verified],
  );
  const models = useMemo(() => new Map(plan.models.map((m) => [m.ref, m])), [plan]);
  const skipped = useMemo(() => new Map(plan.skipped.map((s) => [s.moduleId, s.reason])), [plan]);
  const jobsByRef = useMemo(() => {
    const index = new Map<string, SimulationJob[]>();
    for (const j of plan.jobs)
      for (const ref of j.refs) {
        if (!index.has(ref)) index.set(ref, []);
        index.get(ref)!.push(j);
      }
    return index;
  }, [plan]);
  function locate(ref: string, fallback?: string) {
    const available = jobsByRef.get(ref) ?? [];
    const target = available.find((j) => success.includes(j)) ?? available[0];
    if (!target) {
      if (fallback) choose(fallback);
      return;
    }
    choose(target.moduleId);
    selectMode(target.scenario ?? target.mode);
  }
  function choose(key: string) {
    setChannel('');
    pickVariant(undefined);
    pick(key);
    selectMode('');
    setCursor(0);
  }
  useEffect(() => () => ctrl.current?.abort(), []);
  useEffect(() => {
    if (focus) {
      if (job?.refs.includes(focus)) {
        if (job?.mode !== 'ac' && job?.devices[focus]) setChannel('I(' + focus + ')');
        return;
      }
      const target = graph.modules.find((m) => m.refs.includes(focus));
      locate(focus, target?.id);
    }
  }, [focus, graph]);
  useEffect(() => {
    const reading = probe ? fmt(probe.y[i]) + ' ' + probe.unit : '';
    const errClass = result?.error ? classifyRunError(result.error) : undefined;
    setOverlay(
      (mod &&
        overlayRefs.map((designator) => ({
          designator,
          count: 1,
          ruleId: mod.type,
          title: result?.error || skipped.get(mod.id) || job?.assumption || mod.type,
          severity: !readingRefs.has(designator)
            ? 'unknown'
            : errClass
              ? errClass.state === 'FAIL'
                ? 'fail'
                : 'unknown'
              : probe
                ? 'risk'
                : 'unknown',
          reading:
            designator +
            ' · ' +
            (!readingRefs.has(designator) && job
              ? '未参与'
              : errClass
                ? errClass.state === 'FAIL'
                  ? 'FAIL'
                  : 'UNKNOWN（' + errClass.reasonLabel + '）'
                : reading
                  ? '假设 · ' + probe?.name + ' ' + reading
                  : mod.type + ' UNKNOWN'),
        }))) ??
        [],
    );
  }, [mod, probe, i, result, job, skipped, setOverlay, overlayRefs, readingRefs]);
  const [boot, setBoot] = useState<{ plan: typeof plan; report: BootReport }>();
  const bootReport = boot?.plan === plan ? boot.report : undefined;
  const bootJobs = plan.jobs
    .filter((j) => j.scenario === 'DDR 写入窗口 · 标称' && j.netlist.includes('v(flashcs)'))
    .flatMap((ddr) => {
      const match = plan.jobs.filter(
        (j) =>
          j.scenario === '供电联动 · 9Fh' &&
          j.refs.length === ddr.refs.length &&
          j.refs.every((id) => ddr.refs.includes(id)),
      );
      const mod = match.length === 1 && graph.modules.find((m) => m.id === match[0].moduleId);
      return mod ? [{ mod, id: match[0], ddr }] : [];
    });
  async function startProbe({ mod, id, ddr }: (typeof bootJobs)[number]) {
    if (busy) return;
    const c = new AbortController();
    ctrl.current = c;
    setBusy(true);
    setBoot(undefined);
    try {
      const report = await bootProbe(
        mod,
        id,
        ddr,
        async (j) => {
          c.signal.throwIfAborted();
          setProgress('诊断启动 · ' + j.scenario);
          return solveJob(j, c.signal);
        },
        c.signal,
        undefined,
        graph,
      );
      if (ctrl.current === c && !c.signal.aborted) setBoot({ plan, report });
    } finally {
      if (ctrl.current === c) {
        setProgress(c.signal.aborted ? '已停止' : '启动探针结束');
        setBusy(false);
        ctrl.current = null;
      }
    }
  }
  async function run(queue: SimulationJob[]) {
    setBoot(undefined);
    const c = new AbortController();
    ctrl.current = c;
    setBusy(true);
    save([]);
    setProof(undefined);
    setCursor(0);
    let samples = 0,
      done = 0;
    let history: Run[] = [];
    // Identical isolated fixtures can share a raw plot. Each job maps that
    // plot to its own board references. Never cache errors or warning results.
    const cache = new Map<string, Plot>();
    let cachedSamples = 0,
      hits = 0;
    for (const j of queue) {
      if (c.signal.aborted) break;
      setProgress(done + '/' + queue.length + ' · ' + j.moduleId + ' / ' + j.mode);
      let row: Run = { job: j };
      try {
        const key = JSON.stringify([j.netlist, j.probe]);
        const cached = cache.get(key);
        const p = cached ?? (await solveJob(j, c.signal));
        if (cached) hits++;
        else if (
          !p.warnings.length &&
          cache.size < 128 &&
          cachedSamples + (p.x.length || 1) * (p.traces.length + 1) <= 250000
        ) {
          cachedSamples += (p.x.length || 1) * (p.traces.length + 1);
          cache.set(key, p);
        }
        samples += (p.x.length || 1) * (p.traces.length + 1);
        row.plot = p;
      } catch (e) {
        if (c.signal.aborted) break;
        row.error = String(e);
      }
      done++;
      {
        const next = [...history, row];
        if (samples > 1500000) {
          for (const [k, r] of next.entries()) {
            if (samples <= 1500000 || !r.plot || r === row) continue;
            samples -= (r.plot.x.length || 1) * (r.plot.traces.length + 1);
            next[k] = { job: r.job };
          }
        }
        history = next;
        save(next);
      }
    }
    if (ctrl.current === c && !c.signal.aborted && queue === plan.jobs) {
      setProgress('核对厂家规格和实接波形');
      try {
        const rows = await qualifyModels(graph, plan, history, (j) => solveJob(j, c.signal), c.signal);
        if (ctrl.current === c && !c.signal.aborted) {
          setProgress('核对短时应力波形');
          const stress = await verifyDeviceDomains(rows, (j) => solveJob(j, c.signal), c.signal);
          if (ctrl.current === c && !c.signal.aborted) {
            setProgress('核对耐久试验电激励');
            const life = await assessSignoff(rows, stress, (j) => solveJob(j, c.signal), c.signal);
            if (ctrl.current === c && !c.signal.aborted) setProof({ owner: plan, rows, stress, life });
          }
        }
      } catch (e) {
        if (ctrl.current === c && !c.signal.aborted) {
          setProgress('核验中断 · ' + String(e));
          setBusy(false);
          ctrl.current = null;
          return;
        }
      }
    }
    if (ctrl.current === c) {
      setBusy(false);
      setProgress(
        (c.signal.aborted ? '已停止 · ' : '已结束 · ') + done + '/' + queue.length + ' · 同网表复用 ' + hits,
      );
      ctrl.current = null;
    }
  }
  const [showMissing, show] = useState(false);
  const diagnostics = new Set(plan.jobs.filter((j) => j.diagnostic).map((j) => j.moduleId));
  for (const j of plan.jobs) if (!j.diagnostic) diagnostics.delete(j.moduleId);
  const networks = graph.modules.filter((m) => m.type === 'Board power network');
  const opRun = runs.find(
    (r) => r.job.moduleId === mod?.id && r.job.mode === 'op' && plan.jobs.includes(r.job),
  );
  const tranRun = runs.find(
    (r) => r.job.moduleId === mod?.id && r.job.mode === 'tran' && plan.jobs.includes(r.job),
  );
  const peaks = mod && tranRun?.plot ? boardPeaks(graph, mod, tranRun.job, tranRun.plot) : undefined;
  const balance =
    mod && opRun?.plot
      ? boardBalance(graph, mod, opRun.job, opRun.plot, {
          domainOhms: domain ? Number(domain) : undefined,
          loadOhms: load ? Number(load) : undefined,
        })
      : undefined;
  const serialChecks = useMemo(
    () =>
      runs.flatMap(({ job, plot }) => {
        if (!plot || !plan.jobs.includes(job)) return [];
        const t = checkThermal(job, plot),
          n = verifyNand(job, plot),
          edge = verifyRelease(job, plot),
          pixel = verifyPixel(job, plot),
          levels = probeLevels(job, plot),
          mic = verifyMic(job, plot),
          oring = checkOring(job, plot),
          display = verifyDisplay(job, plot),
          burst = verifyBurst(job, plot),
          advanced = verifyAdvanced(job, plot);
        return n || t || edge || pixel || levels || mic || oring || display || burst || advanced
          ? [{ job, t, n, edge, pixel, levels, mic, oring, display, burst, advanced }]
          : [];
      }),
    [runs, plan],
  );
  const spiChecks = useMemo(
    () =>
      runs.flatMap(({ job, plot }) => {
        const module = byId.get(job.moduleId);
        if (!module || !plot || !plan.jobs.includes(job)) return [];
        const check = verifyPoweredSPI(module, job, plot);
        return check ? [{ job, check, ddr: checkDdr(module, job, plot) }] : [];
      }),
    [byId, plan, runs],
  );
  const busResults = useMemo(
    () =>
      runs.flatMap((r) => {
        if (!r.plot || !plan.jobs.includes(r.job)) return [];
        const address = verifyAddress(r.job, r.plot);
        const result = address
          ? { status: address, checked: address === 'PASS' ? 9 : 0 }
          : verifyBus(r.job, r.plot);
        return result ? [{ ...result, job: r.job }] : [];
      }),
    [runs, plan],
  );
  const logic = useMemo(
    () =>
      graph.modules
        .filter((m) => m.type === 'Logic gate')
        .map((m) => verifyTruthTable(graph, m, plan.jobs, runs)),
    [graph, plan, runs],
  );
  const [onlyDiagnostic, setOnlyDiagnostic] = useState(false);
  const visible = graph.modules
    .filter((m) => !onlyDiagnostic || diagnostics.has(m.id))
    .filter((m) => !showMissing || skipped.has(m.id))
    .filter((m) =>
      [m.id, m.type, ...m.refs, ...m.nets].join(' ').toLowerCase().includes(search.toLowerCase()),
    );
  const [partFilter, setPartFilter] = useState('');
  const directory = useMemo(() => {
    const solved = new Set(success.flatMap((j) => j.refs));
    const failed = new Set<string>();
    const unverifiedErr = new Set<string>();
    for (const r of runs) {
      if (!r.error) continue;
      const cls = classifyRunError(r.error);
      for (const ref of r.job.refs) {
        if (cls.state === 'FAIL') failed.add(ref);
        else unverifiedErr.add(ref);
      }
    }
    const grouped = new Map<string, string[]>();
    for (const m of graph.modules)
      for (const ref of m.refs) {
        if (!grouped.has(ref)) grouped.set(ref, []);
        grouped.get(ref)!.push(m.id);
      }
    return graph.parts.map((p) => ({
      p,
      ids: [
        ...new Set([...(grouped.get(p.id) ?? []), ...(jobsByRef.get(p.id) ?? []).map((j) => j.moduleId)]),
      ],
      model: models.get(p.id),
      solved: solved.has(p.id),
      failed: failed.has(p.id),
      unverifiedErr: !failed.has(p.id) && unverifiedErr.has(p.id),
    }));
  }, [graph, models, runs, success, jobsByRef]);
  const [limit, more] = useState(80);
  const runErrors = useMemo(() => runs.flatMap((r) => (r.error ? [r.error] : [])), [runs]);
  const headerSummary = useMemo(
    () =>
      summarizeAutoLabHeader({
        converged: success.length,
        attempted: runs.length,
        planned: plan.jobs.length,
        skipped: plan.skipped.length,
        diagnostic: diagnostics.size,
        metrics,
        runErrors,
        verified,
      }),
    [success.length, runs.length, plan.jobs.length, plan.skipped.length, diagnostics.size, metrics, runErrors, verified],
  );
  const signoffSummary = useMemo(
    () =>
      proof && proof.owner === plan && proof.life.length > 0
        ? summarizeSignoffTrack(proof.life, proof.stress)
        : undefined,
    [proof, plan],
  );
  const balanceTri = useMemo(
    () =>
      balance
        ? buildBalanceTriColumns({
            watts: balance.watts,
            current: balance.current,
            errorW: balance.errorW,
            beadLoss: balance.beadLoss,
            portLoss: balance.portLoss,
            faultW: balance.faultW,
            domainOhms: domain ? Number(domain) : 1000,
            loadOhms: load ? Number(load) : 1000,
            ports: balance.ports,
            bias: balance.bias,
            rails: balance.rails,
          })
        : undefined,
    [balance, domain, load],
  );
  const activePowerProbe = useMemo(() => {
    const pTrace = plot?.traces.find((t) => t.unit === 'W');
    if (!pTrace) return undefined;
    const peak = pTrace.y.reduce((a, b) => Math.max(a, Math.abs(b)), 0);
    return `${pTrace.name} 峰值 ${formatNumberCompact(peak)} W`;
  }, [plot]);
  return (
    <aside className="space-y-2.5 text-xs break-words">
      {/* Pinned Top Bar: Actions + Ternary Denominator + 4 Core Coverage Capsules */}
      <div className="space-y-2 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-panel)] p-2.5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-1.5">
            <button
              className={field + ' font-semibold text-[var(--accent)]'}
              disabled={busy || !plan.jobs.length}
              onClick={() => run(plan.jobs)}
            >
              自动仿真 · {plan.jobs.length} 工况
            </button>
            <button className={field} disabled={busy || !jobs.length} onClick={() => run(jobs)}>
              仅仿真选中区域
            </button>
            {busy && (
              <button className={field} onClick={() => ctrl.current?.abort()}>
                停止仿真
              </button>
            )}
          </div>
          <div
            role="status"
            className="inline-flex flex-wrap items-center gap-1.5 rounded border border-[var(--border-strong)] bg-[var(--bg-panel-subtle)] px-2 py-1 font-mono text-[11px] font-semibold tabular-nums text-[var(--text-primary)]"
          >
            <span>{headerSummary.denominator.label}</span>
            {progress && (
              <span className="border-l border-[var(--border-subtle)] pl-1.5 font-normal text-[10.5px] text-[var(--text-secondary)]">
                {progress}
              </span>
            )}
          </div>
        </div>
        <div className="flex flex-wrap items-center gap-1.5">
          {headerSummary.capsules.map((cap) => (
            <span
              key={cap.id}
              title={cap.detail}
              className={`inline-flex max-w-full items-center gap-1.5 rounded-full border px-2 py-0.5 font-mono text-[10.5px] leading-tight ${rigorBadgeClass(cap.tone)}`}
            >
              <span className="opacity-80">{cap.title}</span>
              <span className="font-semibold tabular-nums">{cap.value}</span>
            </span>
          ))}
        </div>
      </div>

      {/* Pinned Dual-Track 1000h Endurance Signoff Section (No Double-Collapse) */}
      {signoffSummary && proof && proof.owner === plan && (
        <section className="space-y-2 rounded-md border border-[var(--unknown-border)] bg-[var(--bg-panel)] p-2.5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap items-center gap-1.5">
              <span className={`inline-flex items-center rounded border px-2 py-0.5 font-mono text-[10.5px] font-semibold ${rigorBadgeClass(signoffSummary.fullSignoffStatus)}`}>
                {signoffSummary.bannerLabel}
              </span>
              <RigorBadge
                state={signoffSummary.electricalStatus}
                label={`1000 h 电激励 ${rigorStateLabel(signoffSummary.electricalStatus)} ${signoffSummary.electricalPass}/${signoffSummary.total}`}
              />
              <RigorBadge
                state={signoffSummary.fullSignoffStatus}
                label={`全域签核 ${rigorStateLabel(signoffSummary.fullSignoffStatus)} (${signoffSummary.fullSignoffPass}/${signoffSummary.total})`}
              />
            </div>
            <div className="flex flex-wrap items-center gap-1.5">
              <button
                className={field + ' text-[11px]'}
                onClick={() => download('life.json', JSON.stringify(proof.life, null, 2))}
              >
                导出耐久依据
              </button>
              <button
                className={field + ' text-[11px]'}
                onClick={async () => {
                  try {
                    download('drift-template.json', JSON.stringify(await driftTemplate(graph, proof.life), null, 2));
                  } catch (err) {
                    setDrift({ owner: proof, message: String(err) });
                  }
                }}
              >
                导出阻值漂移模板
              </button>
              <button
                className={field + ' text-[11px]'}
                onClick={async () => {
                  try {
                    download('temperature-template.json', JSON.stringify(await temperatureTemplate(graph, proof.life), null, 2));
                  } catch (err) {
                    setTemperature({ owner: proof, message: String(err) });
                  }
                }}
              >
                导出端点温漂模板
              </button>
            </div>
          </div>

          {/* Energy, Voltage & Non-Electrical Gap Chips */}
          <div className="flex flex-wrap items-center gap-1.5 font-mono text-[10.5px]">
            <span className="rounded border border-[var(--accent-border)] bg-[var(--accent-soft)] px-2 py-0.5 font-semibold text-[var(--accent)] tabular-nums">
              {signoffSummary.energyChip}
            </span>
            <span className="rounded border border-[var(--border-strong)] bg-[var(--bg-panel-subtle)] px-2 py-0.5 font-semibold text-[var(--text-primary)] tabular-nums">
              {signoffSummary.voltageChip}
            </span>
            {signoffSummary.missingChips.map((gap) => (
              <span
                key={gap}
                className={`rounded border px-2 py-0.5 text-[10px] font-medium ${rigorBadgeClass('UNKNOWN')}`}
              >
                缺口 · {gap}
              </span>
            ))}
          </div>

          {/* Per-Component Dual-Track & Tri-Column Dimensional Breakdown (Fits Narrow Sidebar Without Overflow) */}
          <div className="rounded border border-[var(--border-subtle)] bg-[var(--bg-panel)]">
            <div className="grid grid-cols-3 gap-1.5 border-b border-[var(--border-subtle)] bg-[var(--bg-panel-subtle)] px-2 py-1 font-mono text-[10px] font-semibold text-[var(--text-secondary)]">
              <span>激励 V/A</span>
              <span>功率 W/J</span>
              <span>假设 Ω/%</span>
            </div>
            <div className="divide-y divide-[var(--border-subtle)]">
              {signoffSummary.items.map((item) => (
                <div key={item.ref} className="space-y-1 px-2 py-1.5 text-[10.5px]">
                  <div className="flex flex-wrap items-center justify-between gap-1.5">
                    <span className="font-mono font-semibold text-[var(--text-primary)]" title={`${item.ref} ${item.part}`}>
                      {item.ref} · {item.cycles} 次
                    </span>
                    <div className="flex flex-wrap items-center gap-1">
                      <RigorBadge state={item.electricalStatus} label={`电:${rigorStateLabel(item.electricalStatus)}`} />
                      <RigorBadge state={item.fullSignoffStatus} label={`全:${rigorStateLabel(item.fullSignoffStatus)}`} />
                    </div>
                  </div>
                  <div className="grid grid-cols-3 gap-1.5 font-mono text-[10px] tabular-nums leading-snug">
                    <div className="min-w-0 break-words text-[var(--text-primary)]">
                      <div>5s {item.stressVoltageText}</div>
                      <div className="text-[var(--text-secondary)]">1000h 通断</div>
                    </div>
                    <div className="min-w-0 break-words border-l border-[var(--border-subtle)] pl-1.5 text-[var(--text-primary)]">
                      <div>{item.energyText}</div>
                      <div className="text-[var(--text-secondary)]">5s {item.stressEnergyText}</div>
                    </div>
                    <div className="min-w-0 break-words border-l border-[var(--border-subtle)] pl-1.5 text-[var(--text-secondary)]">
                      <div>70/40°C ±TCR</div>
                      <div>缺 {item.missing.length} 项非电</div>
                    </div>
                  </div>
                </div>
              ))}
            </div>
          </div>

          <details className="rounded border border-[var(--border-subtle)] bg-[var(--bg-panel-subtle)] px-2 py-1.5 text-[11px]">
            <summary className="cursor-pointer font-medium text-[var(--text-primary)]">
              实测漂移与端点温漂 JSON 核对入口（独立样品实测回填）
            </summary>
            <div className="mt-2 space-y-2 text-[var(--text-secondary)]">
              <p>各项使用独立样品。填入样品编号、报告索引、试验前后阻值及漂移不确定度（Ω），核对条件后确认。仅比较所填数据。</p>
              <label className="block">
                核对阻值漂移 JSON{' '}
                <input
                  type="file"
                  accept=".json"
                  onChange={async (event) => {
                    const file = event.target.files?.[0];
                    event.target.value = '';
                    if (!file) return;
                    try {
                      if (file.size > 2_000_000) throw Error('文件超过 2 MB');
                      const out = compareDrift(await driftTemplate(graph, proof.life), await file.text());
                      const counts = ['PASS', 'FAIL', 'UNKNOWN'].map(
                        (s) => s + ' ' + out.results.filter((r) => r.status === s).length,
                      );
                      setDrift({
                        owner: proof,
                        message: '阻值漂移 · ' + counts.join(' · ') + ' · 全域未签核',
                        data: JSON.stringify(out, null, 2),
                      });
                    } catch (err) {
                      setDrift({ owner: proof, message: String(err) });
                    }
                  }}
                />
              </label>
              {drift?.owner === proof && (
                <p>
                  {drift.message}{' '}
                  {drift.data && (
                    <button className={field} onClick={() => download('drift.json', drift.data!)}>
                      导出漂移核对结果
                    </button>
                  )}
                </p>
              )}
              <p>核对同件 −55、25、125°C 的电阻和温度系数。需填写独立样品与报告编号、阻值和各点绝对误差界（Ω、°C）。</p>
              <label className="block">
                核对端点温漂 JSON{' '}
                <input
                  type="file"
                  accept=".json"
                  onChange={async (event) => {
                    const file = event.target.files?.[0];
                    event.target.value = '';
                    if (!file) return;
                    try {
                      if (file.size > 2_000_000) throw Error('文件超过 2 MB');
                      const out = compareTemperature(await temperatureTemplate(graph, proof.life), await file.text());
                      const counts = ['PASS', 'FAIL', 'UNKNOWN'].map(
                        (s) => s + ' ' + out.results.filter((r) => r.status === s).length,
                      );
                      setTemperature({
                        owner: proof,
                        message: '端点温漂 · ' + counts.join(' · ') + ' · 全域未签核',
                        data: JSON.stringify(out, null, 2),
                      });
                    } catch (err) {
                      setTemperature({ owner: proof, message: String(err) });
                    }
                  }}
                />
              </label>
              {temperature?.owner === proof && (
                <p>
                  {temperature.message}{' '}
                  {temperature.data && (
                    <button className={field} onClick={() => download('temperature.json', temperature.data!)}>
                      导出温漂核对结果
                    </button>
                  )}
                </p>
              )}
            </div>
          </details>
        </section>
      )}
      {serialChecks.map(({ job, t, n, edge, pixel, levels, mic, oring, display, burst, advanced }) => (
        <div key={job.moduleId + job.scenario}>
          {burst && (
            <>
              {job.scenario} · 预期核对 {burst.status} ·{' '}
              {'count' in burst && (
                <>
                  {burst.bad}/{burst.count} 位违例 · 选通偏移 {burst.skewPs?.toFixed(1)} ps · 供电最低{' '}
                  {burst.minV?.toFixed(4)} V · {burst.biasReview ? '复核偏置' : ''}
                  {burst.flashA !== undefined
                    ? ' · SPI 同步读取 ' + (burst.flashA * 1000).toFixed(3) + ' mA'
                    : ''}
                </>
              )}{' '}
              · 仅电气窗口
            </>
          )}
          {advanced && (
            <>
              {job.scenario} · 预期核对 {advanced.status} · {'detail' in advanced && advanced.detail}
            </>
          )}
          {display && (
            <>
              显示复位核验 · {job.scenario} · {display.status} · 低脉宽 {display.width?.toFixed(2)} µs ·
              未验证屏幕响应
            </>
          )}
          {mic && (
            <>
              I²S 帧核验 · {job.scenario} · {mic.status} · {mic.clocks} 个时钟 · 数据 {mic.word} ·
              未验证声学转换
            </>
          )}
          {oring && (
            <>
              {job.scenario} · {oring.state} · 栅源峰值 {oring.peak?.toFixed(2)} V · 仅驱动上限敏感度，额定 ±8
              V
            </>
          )}
          {levels && (
            <>
              {job.scenario} · {levels.map((r) => (r.settled ? '采样电平有效' : '电平异常')).join(' / ')} ·
              未验证通信
            </>
          )}
          {pixel && (
            <>
              像素时序 · {job.scenario} · 预期核对 {pixel.status} · 供电超出规格，未确认点亮
            </>
          )}
          {edge && (
            <>
              {job.scenario} · SCL {(edge.scl * 1e9).toFixed(1)} ns · SDA {(edge.sda * 1e9).toFixed(1)} ns ·{' '}
              {edge.fastMode
                ? '符合快速模式上升时间'
                : edge.standardMode
                  ? '仅满足标准模式上升时间'
                  : '超过标准模式上升时间'}{' '}
              · 按假设电容
            </>
          )}
          {t && (
            <>
              热偶帧核验 · {job.refs[0]} · {job.scenario} · {t.status}
              {t.status === 'PASS' && (
                <>
                  {' '}
                  · {t.edges} 位 · 冷端 {t.cold} °C · {t.fault ? '开路' : t.hot + ' °C'}
                </>
              )}{' '}
              · 预置转换值，未验证测温
            </>
          )}
          {n && (
            <>
              NAND 核验 · {job.scenario} · {n.status} · {n.clocks} 个时钟 · 回读 {n.id} · 仅识别帧
            </>
          )}
        </div>
      ))}
      {networks.length > 0 && (
        <div className="rounded border border-[var(--border-subtle)] p-2 space-y-2">
          <strong>板级供电联解 · {networks.length} 个独立输入域</strong>
          <p className="flex flex-wrap items-center gap-1.5">
            <span>
              只含已确定变比的电源级及接入的支路。同步使能与外部负载为假设。额定参考来自匹配档案或原理图参数，未标明的限值不参与判断。整板功能
            </span>
            <RigorBadge state="UNKNOWN" />
          </p>
          {networks.some((n) => n.biasNodes?.length) && (
            <label>
              联合偏置故障{' '}
              <select
                className={field}
                disabled={busy}
                value={faultNet}
                onChange={(e) => {
                  setFaultNet(e.target.value);
                  save([]);
                  setProof(undefined);
                  setProgress('');
                }}
              >
                <option value="">无</option>
                {[...new Set(networks.flatMap((n) => n.biasNodes ?? []))].map((n) => (
                  <option key={n} value={n}>
                    {n} 对地 10 Ω
                  </option>
                ))}
              </select>
            </label>
          )}
          {networks.map((n) => (
            <button
              key={n.id}
              className={field}
              disabled={busy || skipped.has(n.id)}
              onClick={() => {
                choose(n.id);
                run(plan.jobs.filter((j) => j.moduleId === n.id));
              }}
            >
              联合上电 · {n.inputs[0]} → {n.outputs.length} 路 / {n.refs.length} 件
            </button>
          ))}
          {graph.modules
            .filter((m) => m.type === 'Powered SPI identification')
            .map((m) => (
              <button
                key={m.id}
                className={field}
                disabled={busy || skipped.has(m.id)}
                onClick={() => {
                  choose(m.id);
                  run(plan.jobs.filter((j) => j.moduleId === m.id));
                }}
              >
                动态联算 · SPI 识别{m.outputs.length === 41 ? ' + DDR 电平' : ''} / {m.refs.length} 件
              </button>
            ))}
          {plan.jobs
            .filter((j) => j.scenario === 'DDR 写入窗口 · 标称')
            .map((j) => (
              <button
                key={j.moduleId}
                className={field}
                disabled={busy}
                onClick={() => {
                  choose(j.moduleId);
                  run(
                    plan.jobs.filter(
                      (t) => t.moduleId === j.moduleId && t.scenario?.startsWith('DDR 写入窗口'),
                    ),
                  );
                }}
              >
                DDR 联算 · 800 MHz / 4 工况
              </button>
            ))}
          {bootJobs.map((x) => (
            <button key={x.ddr.moduleId} className={field} disabled={busy} onClick={() => startProbe(x)}>
              固件探针 · SPI 取指与 DQS 训练
            </button>
          ))}
          {bootReport && (
            <div>
              <strong>
                诊断固件 {bootReport.status} · {bootReport.detail}
              </strong>
              <p>
                SPI ID {bootReport.id} · 读回 {bootReport.bytes?.length ?? 0} 字节 · 执行{' '}
                {bootReport.steps.length} 条指令
              </p>
              <p>{bootReport.training?.detail}</p>
              <p>{bootReport.readback?.detail}</p>
              {bootReport.continuous && (
                <p>
                  单次积分写转读 · {bootReport.continuous.status} · {bootReport.continuous.bad}/512 位违例 ·
                  最小电平裕量 {bootReport.continuous.margin.toFixed(3)} V · 最低供电{' '}
                  {bootReport.continuous.minV.toFixed(4)} V · 采样保持等效
                </p>
              )}
              {bootReport.peripheral && (
                <details>
                  <summary>外围联算 · {bootReport.peripheral.status} · {bootReport.peripheral.parts}/{bootReport.peripheral.total} 件 ·
                    新增支路有响应 {bootReport.peripheral.measured}/{bootReport.peripheral.meters.length}</summary>
                  <p>同一瞬态网表，分两组探针复算。弱偏置与高阻端口夹具，按键保持断开，保护器件仅验证关断负载。
                    晶体为小信号等效，未验证起振、协议或系统功能。</p>
                  {bootReport.peripheral.meters.map(m => <p key={m.ref}>{m.ref} · {m.model} ·
                    最大绝对电流 {m.peakA?.toExponential(4)} A</p>)}
                </details>
              )}
              {bootReport.gpio && <p>GPIO 联算 · {bootReport.gpio.status} · {bootReport.gpio.parts} 件 ·
                {bootReport.gpio.branches.length} 路上拉 · 稳态合计峰值 {(bootReport.gpio.peakA*1000).toFixed(3)} mA ·
                假设 25Ω 下拉及外设高阻</p>}
              {[bootReport.switching, bootReport.opposite].map((v, i) => v && (
                <p key={i}>
                  {i ? '相邻反向翻转' : '全线同步翻转'} · {v.status} · {v.bad}/512 位违例 ·
                  最小裕量 {v.margin.toFixed(3)} V · 局部供电 {v.localMinV?.toFixed(4)} 至 {v.localMaxV?.toFixed(4)} V
                  （假设封装阻抗和相邻线耦合）
                </p>
              ))}
              {bootReport.readback && (
                <p>
                  写入采样{' '}
                  {bootReport.readback.words.map((n) => (n >>> 0).toString(16).padStart(8, '0')).join(' ')}
                </p>
              )}
              <p>仅 RV64I 诊断程序与仿真邮箱。各事务从零重放，未运行厂家 BootROM、真实 PHY 或系统固件。</p>
              <button
                className={field}
                onClick={() => download('probe.json', JSON.stringify(bootReport, null, 2))}
              >
                导出启动记录
              </button>
            </div>
          )}
          {spiChecks.length > 0 && (
            <div>
              <strong>SPI 波形核验 · 预置器件 ID 的行为模型，未验证启动固件</strong>
              {spiChecks.map(({ job, check: c, ddr }) => (
                <div key={job.moduleId + job.scenario}>
                  {job.scenario} · {c.status}
                  {c.minV !== undefined && (
                    <>
                      {' '}
                      · {c.clocks} 个时钟 · 指令 {c.command} · 回读 {c.id} · 采样最低 {c.minV.toFixed(4)} V ·
                      访问峰值 {(c.maxA! * 1000).toFixed(3)} mA · 输入变化 {(c.deltaA! * 1000).toFixed(3)} mA
                    </>
                  )}
                  {ddr && (
                    <div>
                      DDR 慢速电平 · {ddr.state} · {ddr.count ?? 0} 位采样
                      {ddr.fraction !== undefined && <> · VREFDQ / VDDQ {(ddr.fraction * 100).toFixed(2)}%</>}
                      {ddr.high !== undefined && (
                        <>
                          {' '}
                          · 高侧 {ddr.high.toFixed(3)} V · 低侧 {ddr.low!.toFixed(3)} V
                        </>
                      )}{' '}
                      · 偏置按主控指南和对应存储器核对，未验证读写和时序
                    </div>
                  )}
                </div>
              ))}
            </div>
          )}
          {peaks && (
            <details open={peaks.some((p) => p.over)}>
              <summary>瞬态峰值 · {peaks.filter((p) => p.over).length} 级超过连续电流参考</summary>
              {peaks.map((p) => (
                <p key={p.ref} className={p.over ? 'text-[var(--danger)]' : ''}>
                  {p.ref} · {fmt(p.peak)} A @ {fmt(p.time)} s · 连续参考{' '}
                  {p.limit ? fmt(p.limit) + ' A' : '未知'} {p.over ? '· 需核对浪涌与限流' : ''}
                </p>
              ))}
            </details>
          )}
          {balance?.violations.map((x) => (
            <p key={x} className="text-[var(--danger)]">
              直流模型越界 · {x}
            </p>
          ))}
          {balance && balanceTri && (
            <div className="space-y-2">
              <div className="flex flex-wrap items-center gap-2">
                <RigorBadge
                  state={balance.balanced ? 'PASS' : 'FAIL'}
                  label={balance.balanced ? '直流收支闭合' : '直流收支偏差过大'}
                />
                <span className="text-[11px] text-[var(--text-secondary)]">非实测芯片功耗 · 按量纲分栏</span>
              </div>
              <div className="rounded border border-[var(--border-subtle)] bg-[var(--bg-panel)]">
                <div className="grid grid-cols-3 gap-1.5 border-b border-[var(--border-subtle)] bg-[var(--bg-panel-subtle)] px-2 py-1 font-mono text-[10px] font-semibold text-[var(--text-secondary)]">
                  <span>激励 V/A</span>
                  <span>功率 W/J</span>
                  <span>假设 Ω/%</span>
                </div>
                {[balanceTri.summary, ...balanceTri.rails].map((row) => (
                  <div key={row.id} className="space-y-0.5 border-t border-[var(--border-subtle)] px-2 py-1.5 first:border-t-0">
                    <div className="font-mono text-[10.5px] font-semibold text-[var(--text-primary)]">{row.subject}</div>
                    <div className="grid grid-cols-3 gap-1.5 font-mono text-[10px] tabular-nums leading-snug">
                      <span className="min-w-0 break-words text-[var(--text-primary)]">{row.stimulus}</span>
                      <span className="min-w-0 break-words border-l border-[var(--border-subtle)] pl-1.5 text-[var(--text-primary)]">{row.power}</span>
                      <span className="min-w-0 break-words border-l border-[var(--border-subtle)] pl-1.5 text-[var(--text-secondary)]">{row.assumption}</span>
                    </div>
                  </div>
                ))}
              </div>
              {balanceTri.ports.length > 0 && (
                <details>
                  <summary className="cursor-pointer font-medium">供电端口明细 · {balanceTri.ports.length}</summary>
                  <div className="mt-1 rounded border border-[var(--border-subtle)] bg-[var(--bg-panel)]">
                    <div className="grid grid-cols-3 gap-1.5 border-b border-[var(--border-subtle)] bg-[var(--bg-panel-subtle)] px-2 py-1 font-mono text-[10px] font-semibold text-[var(--text-secondary)]">
                      <span>激励 V/A</span>
                      <span>功率 W/J</span>
                      <span>假设 Ω/%</span>
                    </div>
                    {balanceTri.ports.map((row) => (
                      <div key={row.id} className="space-y-0.5 border-t border-[var(--border-subtle)] px-2 py-1">
                        <div className="font-mono text-[10px] font-semibold text-[var(--text-primary)]">{row.subject}</div>
                        <div className="grid grid-cols-3 gap-1.5 font-mono text-[10px] tabular-nums leading-snug">
                          <span className="min-w-0 break-words text-[var(--text-primary)]">{row.stimulus}</span>
                          <span className="min-w-0 break-words border-l border-[var(--border-subtle)] pl-1.5 text-[var(--text-primary)]">{row.power}</span>
                          <span className="min-w-0 break-words border-l border-[var(--border-subtle)] pl-1.5 text-[var(--text-secondary)]">{row.assumption}</span>
                        </div>
                      </div>
                    ))}
                  </div>
                </details>
              )}
              {balanceTri.bias.length > 0 && (
                <details open={!!balance.faultW}>
                  <summary className="cursor-pointer font-medium">
                    偏置、终端与复位 · {balanceTri.bias.length} 路 · 故障支路 {fmt(balance.faultW)} W
                  </summary>
                  <div className="mt-1 rounded border border-[var(--border-subtle)] bg-[var(--bg-panel)]">
                    <div className="grid grid-cols-3 gap-1.5 border-b border-[var(--border-subtle)] bg-[var(--bg-panel-subtle)] px-2 py-1 font-mono text-[10px] font-semibold text-[var(--text-secondary)]">
                      <span>激励 V/A</span>
                      <span>功率 W/J</span>
                      <span>假设 Ω/%</span>
                    </div>
                    {balanceTri.bias.map((row) => (
                      <div key={row.id} className="space-y-0.5 border-t border-[var(--border-subtle)] px-2 py-1">
                        <div className="font-mono text-[10px] font-semibold text-[var(--text-primary)]">{row.subject}</div>
                        <div className="grid grid-cols-3 gap-1.5 font-mono text-[10px] tabular-nums leading-snug">
                          <span className="min-w-0 break-words text-[var(--text-primary)]">{row.stimulus}</span>
                          <span className="min-w-0 break-words border-l border-[var(--border-subtle)] pl-1.5 text-[var(--text-primary)]">{row.power}</span>
                          <span className="min-w-0 break-words border-l border-[var(--border-subtle)] pl-1.5 text-[var(--text-secondary)]">{row.assumption}</span>
                        </div>
                      </div>
                    ))}
                  </div>
                </details>
              )}
            </div>
          )}
        </div>
      )}
      {runs
        .filter(
          (r) =>
            r.plot &&
            plan.jobs.includes(r.job) &&
            graph.modules.some((m) => m.id === r.job.moduleId && m.type === 'Three phase bridge'),
        )
        .map((r) => (
          <p key={r.job.moduleId}>六步换相核对 · {verifyBridge(r.plot!)} · 仅阻性星形负载，不含电机反电势</p>
        ))}
      {busResults.length > 0 && (
        <details>
          <summary>
            已测总线工况 · {busResults.filter((r) => r.status === 'PASS').length}/{busResults.length} 通过
          </summary>
          {busResults.map(({ job, status, checked }) => (
            <p key={job.moduleId + '-' + job.scenario}>
              {job.refs[0]} · {job.scenario} · {status} · 核对 {checked} 个位状态
            </p>
          ))}
          <p>仅验证端口激励和采样，不含固件与完整协议。</p>
        </details>
      )}
      {logic.length > 0 && (
        <details>
          <summary>
            静态逻辑验证 · {logic.filter((x) => x.status === 'PASS').length}/{logic.length}
          </summary>
          {logic.map((x) => (
            <button key={x.id} className={field} onClick={() => choose(x.id)}>
              {x.ref} · {x.status} · {x.passed}/{x.expected} 个输出断言
            </button>
          ))}
          <p>限原图可达输入、上下拉与稳态输出，不验证传播延时及完整器件功能。</p>
        </details>
      )}
      {base && variants.length > 0 && (
        <details>
          <summary className="cursor-pointer">故障注入与容差扫描 · {base.probe}</summary>
          <p>
            直接映射的数值 RLC，假设 ±5%，均匀抽样 12 次。2–6
            件枚举全部角点。仅比较当前测点，近似故障与公差分别查看。点击行查看波形及网表。
          </p>
          <button
            className={field}
            disabled={busy}
            onClick={() => {
              pickVariant(undefined);
              run([base, ...variants]);
            }}
          >
            运行故障与容差 · {variants.length + 1}
          </button>
          <div className="max-h-48 overflow-auto space-y-1">
            {[base, ...variants].map((j, k) => {
              const r = runs.find((r) => r.job === j);
              const bounds = r?.plot && stressRange(j, r.plot);
              const errClass = r?.error ? classifyRunError(r.error) : undefined;
              return (
                <button
                  key={k}
                  aria-pressed={job === j}
                  className={
                    'flex w-full flex-wrap items-center gap-1.5 text-left ' +
                    (job === j ? 'text-[var(--accent)]' : '')
                  }
                  onClick={() => {
                    pickVariant(k ? j : undefined);
                    setCursor(0);
                  }}
                >
                  <span>{k ? j.scenario : '基准'}</span>
                  {errClass ? (
                    <>
                      <RigorBadge state={errClass.state} label={`${errClass.state} · ${errClass.reasonLabel}`} />
                      <span className="truncate text-[10.5px] text-[var(--text-secondary)]">{r?.error}</span>
                    </>
                  ) : bounds ? (
                    <span className="font-mono tabular-nums">
                      {fmt(bounds.min)} … {fmt(bounds.max)} {bounds.unit}
                    </span>
                  ) : r ? (
                    <RigorBadge state="UNKNOWN" />
                  ) : (
                    <span className="text-[var(--text-tertiary)]">待运行</span>
                  )}
                </button>
              );
            })}
          </div>
        </details>
      )}
      {/* Tri-Column Parameter & Dimensional Readout Grid: 激励 V/A | 功率 W/J | 假设 Ω/% */}
      <div className="grid grid-cols-3 gap-2 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-panel)] p-2">
        <div className="min-w-0 space-y-1.5">
          <div className="border-b border-[var(--border-subtle)] pb-1 font-mono text-[10.5px] font-semibold text-[var(--text-primary)]">
            激励 V/A
          </div>
          {[
            ['激励 (V)', voltage, V, '按工况'],
            ['采样压降 (A)', current, A, '按工况'],
            ['电源扫载 (A)', sweep, setSweep, '关闭'],
          ].map(([label, value, set, placeholder], k) => (
            <label key={k} className="block space-y-0.5 text-[10px] text-[var(--text-secondary)]">
              <span className="block leading-tight">{String(label)}</span>
              <input
                className={field + ' w-full py-0.5 font-mono text-[10.5px] tabular-nums text-[var(--text-primary)]'}
                type="number"
                disabled={busy}
                value={String(value)}
                placeholder={String(placeholder)}
                onChange={(e) => {
                  (set as typeof V)(e.target.value);
                  save([]);
                  setProof(undefined);
                  setProgress('');
                }}
              />
            </label>
          ))}
        </div>

        <div className="min-w-0 space-y-1.5 border-l border-[var(--border-subtle)] pl-2">
          <div className="border-b border-[var(--border-subtle)] pb-1 font-mono text-[10.5px] font-semibold text-[var(--text-primary)]">
            功率 W/J
          </div>
          <div className="space-y-1.5 font-mono text-[10px] tabular-nums text-[var(--text-secondary)]">
            <div>
              <div className="leading-tight">板级输入</div>
              <div className="font-semibold text-[var(--text-primary)]">
                {balance ? `${formatNumberCompact(balance.watts)} W` : '待求解'}
              </div>
            </div>
            <div>
              <div className="leading-tight">收支残差</div>
              <div className="font-semibold text-[var(--text-primary)]">
                {balance ? `${formatNumberCompact(balance.errorW)} W` : '—'}
              </div>
            </div>
            <div>
              <div className="leading-tight">耐久电能</div>
              <div className="break-words font-semibold text-[var(--text-primary)]">
                {signoffSummary ? signoffSummary.energyChip.replace(/^1000 h 平台电能\s*/, '') : 'UNKNOWN'}
              </div>
            </div>
            {activePowerProbe && (
              <div className="break-words text-[var(--accent)]">{activePowerProbe}</div>
            )}
          </div>
        </div>

        <div className="min-w-0 space-y-1.5 border-l border-[var(--border-subtle)] pl-2">
          <div className="border-b border-[var(--border-subtle)] pb-1 font-mono text-[10.5px] font-semibold text-[var(--text-primary)]">
            假设 Ω/%
          </div>
          {[
            ['负载 (Ω)', load, L, '按工况'],
            ['联合每域 (Ω)', domain, setDomain, '1000'],
          ].map(([label, value, set, placeholder], k) => (
            <label key={k} className="block space-y-0.5 text-[10px] text-[var(--text-secondary)]">
              <span className="block leading-tight">{String(label)}</span>
              <input
                className={field + ' w-full py-0.5 font-mono text-[10.5px] tabular-nums text-[var(--text-primary)]'}
                type="number"
                disabled={busy}
                value={String(value)}
                placeholder={String(placeholder)}
                onChange={(e) => {
                  (set as typeof V)(e.target.value);
                  save([]);
                  setProof(undefined);
                  setProgress('');
                }}
              />
            </label>
          ))}
          <div className="space-y-0.5 font-mono text-[10px] text-[var(--text-secondary)]">
            <div className="leading-tight">容差 / 阶跃</div>
            <div className="font-semibold text-[var(--text-primary)]">±5% / ±2%</div>
          </div>
        </div>
      </div>
      <p className="text-[var(--warn)]">局部结构可能重叠，方向和用途需核对。隔离测试不能合计为整板结果。</p>
      <details>
        <summary className="cursor-pointer">
          覆盖率与证据 · {graph.parts.length} 元件 / {graph.nets.length} 网络
        </summary>
        <input
          className={field}
          placeholder="查位号、型号、未参与、未分区、失败"
          value={partFilter}
          onChange={(e) => setPartFilter(e.target.value)}
        />
        <div className="max-h-52 overflow-auto">
          {directory.map(({ p, ids, model, solved, failed, unverifiedErr }) => {
            const label = [
              p.id,
              p.partNumber,
              p.kind,
              solved ? '已参与' : '未参与',
              failed ? 'FAIL' : unverifiedErr ? 'UNKNOWN' : '',
              ids.length ? ids.join(' ') : '未分区',
              model?.scope,
              model?.reason,
            ].join(' ');
            if (!label.toLowerCase().includes(partFilter.toLowerCase())) return null;
            return (
              <button
                className="flex w-full items-center gap-1.5 py-1 text-left"
                key={p.id}
                onClick={() => {
                  if (ids.length) locate(p.id, ids[0]);
                  setOverlay([
                    {
                      designator: p.id,
                      count: 1,
                      ruleId: p.kind,
                      title: label,
                      severity: failed ? 'fail' : 'unknown',
                      reading: p.id + ' · ' + p.kind,
                    },
                  ]);
                }}
              >
                {(failed || unverifiedErr) && <RigorBadge state={failed ? 'FAIL' : 'UNKNOWN'} />}
                <span className="truncate">{label}</span>
              </button>
            );
          })}
        </div>
        {Object.entries(metrics).map(([name, { n, d }]) => (
          <p key={name} className="flex items-center gap-1.5">
            <span>{name === '完整功能模型' ? '完整功能模型（限直流电阻，多器件工况）' : name} ·</span>
            {d ? <span className="font-mono tabular-nums">{n}/{d}</span> : <RigorBadge state="UNKNOWN" />}
          </p>
        ))}
      </details>
      {verified && verified.length > 0 && (
        <details>
          <summary>
            器件功能核验 · {verified.filter((r) => r.status === 'PASS').length}/{verified.length} · 限所列范围
          </summary>
          <button
            className={field}
            onClick={() => download('model-evidence.json', JSON.stringify(verified, null, 2))}
          >
            导出核验依据
          </button>
          {proof?.stress.length ? (
            <details>
              <summary>
                短时应力 · {proof.stress.filter((r) => r.status === 'PASS').length}/{proof.stress.length} ·
                应力后阻值漂移待实测
              </summary>
              <button
                className={field}
                onClick={() => download('pulse.json', JSON.stringify(proof.stress, null, 2))}
              >
                导出应力依据
              </button>
              {proof.stress.map((x) => (
                <p key={x.ref} className="flex flex-wrap items-center gap-1.5">
                  <span className="font-mono font-semibold">{x.ref}</span>
                  <RigorBadge state={normalizeRigorState(x.status)} />
                  <RigorBadge state={normalizeRigorState(x.fullSignoff)} label="全域:UNKNOWN" />
                  <span className="font-mono tabular-nums">{formatNumberCompact(x.volts)} V / {formatNumberCompact(x.joules)} J</span>
                  <span>· {x.detail}</span>
                </p>
              ))}
            </details>
          ) : null}
          {verified.map((r) => (
            <p key={r.ref} className="flex flex-wrap items-center gap-1.5">
              <span className="font-mono font-semibold">{r.ref}</span>
              <span>· {r.part}</span>
              <RigorBadge state={normalizeRigorState(r.status)} />
              <span>· {r.scope} · {r.reason} · {r.checks} 点</span>{' '}
              <a href={r.source} rel="noreferrer" target="_blank">
                厂家资料
              </a>
            </p>
          ))}
        </details>
      )}
      <label className="block">
        <input
          type="checkbox"
          checked={showMissing}
          onChange={(e) => {
            show(e.target.checked);
            if (e.target.checked) setOnlyDiagnostic(false);
          }}
        />{' '}
        只看未生成工况的模块
      </label>
      <label className="block">
        <input
          type="checkbox"
          checked={onlyDiagnostic}
          onChange={(e) => {
            setOnlyDiagnostic(e.target.checked);
            if (e.target.checked) show(false);
          }}
        />{' '}
        只看局部诊断（不验证完整功能）
      </label>
      <input
        className={field + ' w-full'}
        placeholder={'筛选 ' + graph.modules.length + ' 个模块、位号或网络'}
        value={search}
        onChange={(e) => filter(e.target.value)}
      />
      <div className="max-h-44 overflow-auto rounded border border-[var(--border-subtle)]">
        {visible.slice(0, limit).map((m) => {
          const modStatus = classifyModuleRunStatus({
            errors: runs.filter((r) => r.job.moduleId === m.id && r.error).map((r) => r.error!),
            skipped: skipped.has(m.id),
            solved: success.some((j) => j.moduleId === m.id),
            diagnostic: diagnostics.has(m.id),
          });
          return (
            <button
              key={m.id}
              aria-pressed={m === mod}
              className={
                'flex w-full items-center justify-between gap-2 text-left px-2 py-1.5 ' +
                (m === mod ? 'bg-[var(--accent-soft)] text-[var(--accent)]' : 'hover:bg-[var(--surface-hover)]')
              }
              onClick={() => choose(m.id)}
            >
              <span className="min-w-0 truncate">
                {diagnostics.has(m.id) && '局部诊断 · '}
                {m.id} · {m.type} · {m.outputs.join(', ') || m.refs[0]}
              </span>
              <RigorBadge state={modStatus.state} label={modStatus.label} />
            </button>
          );
        })}
        {visible.length > limit && <button onClick={() => more(limit + 80)}>继续显示</button>}
      </div>

      {mod && (
        <>
          <strong>
            {mod.id} · {mod.type} · 局部结构置信度 {Math.round(mod.confidence * 100)}%
          </strong>
          <p className="flex flex-wrap items-center gap-1.5">
            <span>
              {mod.inputs.join(', ') || '?'} → {mod.outputs.join(', ') || '?'} · 参考
            </span>
            {mod.ground ? <span className="font-mono">{mod.ground}</span> : <RigorBadge state="UNKNOWN" />}
          </p>
          <p>
            {mod.evidence.join(' · ')}{' '}
            {Object.entries(mod.parameters)
              .map(([k, v]) => k + '=' + fmt(v))
              .join(' · ')}
          </p>
          <p>
            依赖{' '}
            {mod.dependencies.length
              ? mod.dependencies.map((dep) => (
                  <button key={dep} className={field} onClick={() => choose(dep)}>
                    {dep} {byId.get(dep)?.type}
                  </button>
                ))
              : '—'}{' '}
            · 控制 {mod.controls.join(', ') || '—'} {mod.feedback && ' · 反馈环路'}
          </p>
          {job?.diagnostic && (
            <p className="flex flex-wrap items-center gap-1.5 text-[var(--unknown)]">
              <RigorBadge state="UNKNOWN" />
              <span>局部诊断 · 仅验证下列测试条件，功能状态未核实</span>
            </p>
          )}
          {skipped.has(mod.id) && (
            <p className="flex flex-wrap items-center gap-1.5 text-[var(--unknown)]">
              <RigorBadge state="UNKNOWN" />
              <span>{skipped.get(mod.id)}</span>
            </p>
          )}
          {jobs.length > 0 && mod.missing.length > 0 && (
            <p className="text-[var(--warn)]">验证边界 · {mod.missing.join(' · ')}</p>
          )}
          {job && (
            <p>
              工况涉及 {job.refs.length} 件 · {job.refs.join('、')}
            </p>
          )}
          {jobs.map((j) => (
            <button
              className={field + (j === job ? ' text-[var(--accent)]' : '')}
              key={j.scenario ?? j.mode}
              onClick={() => {
                pickVariant(undefined);
                selectMode(j.scenario ?? j.mode);
                setCursor(0);
              }}
            >
              {j.scenario ?? j.mode.toUpperCase()}
            </button>
          ))}
          {job && (
            <>
              <p>{job.assumption}</p>
              {plot && (
                <div className="flex flex-wrap gap-1">
                  {plot.traces
                    .filter((t) => /^[VIP]\(/.test(t.name))
                    .map((t) => (
                      <button
                        className={field + (probe === t ? ' text-[var(--accent)]' : '')}
                        key={t.name}
                        onClick={() => setChannel(t.name)}
                      >
                        {t.name}
                      </button>
                    ))}
                </div>
              )}
              <button
                className={field}
                onClick={() =>
                  download('module-' + mod.id + '-' + (job.scenario ?? job.mode) + '.cir', job.netlist)
                }
              >
                导出网表
              </button>
              {plot && (
                <button className={field} onClick={() => exportData(plot, job.mode)}>
                  波形 CSV
                </button>
              )}
              {result?.error && (() => {
                const errClass = classifyRunError(result.error);
                return (
                  <p
                    role="alert"
                    className={`flex flex-wrap items-center gap-1.5 rounded border px-2 py-1 ${rigorBadgeClass(errClass.state)}`}
                  >
                    <RigorBadge state={errClass.state} label={`${errClass.state} · ${errClass.reasonLabel}`} />
                    <span>{result.error}</span>
                  </p>
                );
              })()}
              {result && !result.error && !plot && <p>波形缓存已释放，请单独重跑。</p>}
              {probe && (
                <p className="font-mono">
                  {probe.name} · min {fmt(probe.y.reduce((a, b) => Math.min(a, b)))} / max{' '}
                  {fmt(probe.y.reduce((a, b) => Math.max(a, b)))} {probe.unit}
                </p>
              )}
              {step && (
                <p className="flex flex-wrap items-center gap-1.5">
                  <span>
                    阶跃前 {fmt(step.base)} V · 跌落 {fmt(step.droop)} V · 过冲 {fmt(step.overshoot)} V ·
                    卸载后回到 ±2%
                  </span>
                  {step.recovery === undefined ? (
                    <>
                      <RigorBadge state="UNKNOWN" />
                      <span className="text-[var(--unknown)]">观察窗内未确认</span>
                    </>
                  ) : (
                    <span className="font-mono tabular-nums">{fmt(step.recovery)} s</span>
                  )}
                </p>
              )}
              {plot &&
                host &&
                createPortal(
                  <div className={field + ' max-h-[42vh] overflow-auto'}>
                    <Scope
                      key={mod.id + (job.scenario ?? job.mode) + probe?.name}
                      plot={plot}
                      mode={job.mode}
                      params={job.mode === 'dc' ? (/\.dc\s+i/i.test(job.netlist) ? 'I' : 'V') : ''}
                      channels={[probe?.name ?? job.probe]}
                      cursor={i}
                      setCursor={setCursor}
                    />
                  </div>,
                  host,
                )}
            </>
          )}
          <details>
            <summary>网络和测点</summary>
            {mod.nets.map((n) => {
              const name = 'V(' + n + ')';
              const net = graph.nets.find((t) => t.id === n);
              return (
                <p key={n}>
                  <button
                    className={field}
                    disabled={!plot?.traces.some((t) => t.name === name)}
                    onClick={() => setChannel(name)}
                  >
                    {n}
                  </button>{' '}
                  {net?.members.length} 件 · {net?.ground ? '参考网' : net?.sources.join('、') || '来源未知'}
                </p>
              );
            })}
          </details>
          <button className={field} onClick={() => manual(mod.refs)}>
            手动模型与引脚映射
          </button>
          {overlayRefs.map((ref) => {
            const m = models.get(ref);
            return (
              <p key={ref}>
                {ref} · {m?.kind} · {m?.source} · {m?.reason} {mod.shared.includes(ref) && ' · 共享'}
              </p>
            );
          })}
        </>
      )}
      <details>
        <summary>未纳入原始拓扑分区 · {graph.unclassified.length}</summary>
        {graph.unclassified.map((ref) => (
          <p key={ref}>
            {ref} · {models.get(ref)?.reason} ·{' '}
            {jobsByRef.has(ref) ? (
              <button className={field} onClick={() => locate(ref)}>
                查看关联工况 · {jobsByRef.get(ref)!.length}
              </button>
            ) : (
              '无匹配拓扑'
            )}
          </p>
        ))}
      </details>
    </aside>
  );
}
