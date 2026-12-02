import { buildBranchTargetProgress, roundTargetMoney, salesTargetProgress, type BranchTargetSnapshot } from '../../lib/financeBranchTargets';

const money = new Intl.NumberFormat('es-MX', { style: 'currency', currency: 'MXN' });

const ProgressBar = ({ label, progress }: { label: string; progress: ReturnType<typeof salesTargetProgress> }) => {
  const { percentage, sales, target, remaining } = progress;
  const width = Math.max(0, Math.min(100, percentage ?? 0));
  return (
    <div className="space-y-2">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <h4 className="font-semibold text-cc-cream">{label}</h4>
        <span className="font-bold text-cc-primary">{percentage == null ? 'Sin meta definida' : `${percentage.toFixed(1)}% alcanzado`}</span>
      </div>
      <div className="h-3 overflow-hidden rounded-full bg-white/10" aria-hidden="true">
        <div className="h-full rounded-full bg-gradient-to-r from-yellow-400 to-amber-500" style={{ width: `${width}%` }} />
      </div>
      <div className="flex flex-wrap justify-between gap-1 text-sm text-cc-text-muted">
        <span>Ventas acumuladas {money.format(sales)} · Meta {money.format(target)}</span>
        <span>Faltan {money.format(remaining)}</span>
      </div>
    </div>
  );
};

export const BranchSalesTargetProgress = ({ snapshot, generated, b2b, legacyTarget }: {
  snapshot: BranchTargetSnapshot | null;
  generated: number;
  b2b: number;
  legacyTarget: number;
}) => {
  const split = snapshot ? buildBranchTargetProgress(snapshot) : null;
  const outside = [
    { label: 'Pedidos sin sucursal verificable', amount: Number(snapshot?.sales.orders ?? 0) },
    { label: 'Socios comerciales sin sucursal verificable', amount: b2b },
    { label: 'Delivery sin sucursal verificable', amount: Number(snapshot?.sales.delivery ?? 0) },
    { label: 'Otras ventas fuera de las dos sucursales', amount: Number(snapshot?.sales.other ?? 0) },
  ];
  const outsideTotal = roundTargetMoney(outside.reduce((sum, row) => sum + row.amount, 0));
  const difference = split ? roundTargetMoney(generated - split.consolidated.sales - outsideTotal) : 0;

  return (
    <section className="space-y-4 rounded-xl border border-cc-primary/20 bg-cc-surface p-6">
      <h3 className="text-lg font-bold text-cc-cream">Progreso de Meta Mensual</h3>
      {!snapshot ? (
        <p role="alert" className="text-sm text-amber-300">No se pudo consultar el avance por sucursal.</p>
      ) : !split ? (
        <ProgressBar label="Meta global" progress={salesTargetProgress(generated, legacyTarget)} />
      ) : (
        <>
          <ProgressBar label="Consolidado de las dos sucursales" progress={split.consolidated} />
          <div className="grid gap-3 sm:grid-cols-2">
            {split.branches.map(branch => (
              <div key={branch.code} className="rounded-lg border border-white/10 p-3">
                <ProgressBar label={branch.label} progress={branch} />
              </div>
            ))}
          </div>
          <div className="space-y-2 rounded-lg bg-black/20 p-3 text-sm text-cc-text-muted">
            <h4 className="font-semibold text-cc-cream">Ventas fuera del avance por sucursal</h4>
            <dl className="grid gap-x-6 gap-y-1 sm:grid-cols-2">
              {outside.filter(row => row.amount !== 0).map(row => (
                <div key={row.label} className="flex justify-between gap-2"><dt>{row.label}</dt><dd>{money.format(row.amount)}</dd></div>
              ))}
              <div className="flex justify-between gap-2"><dt>Total fuera del avance</dt><dd>{money.format(outsideTotal)}</dd></div>
              <div className="flex justify-between gap-2"><dt>Total de ventas del resumen</dt><dd>{money.format(generated)}</dd></div>
            </dl>
            {difference !== 0 && <p className="text-amber-300" role="status">Diferencia con el resumen del mes: {money.format(difference)}.</p>}
          </div>
        </>
      )}
    </section>
  );
};
