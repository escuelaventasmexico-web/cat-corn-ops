import { useEffect, useState } from 'react';
import { supabase } from '../../supabase';
import { Target, X, Save, AlertCircle } from 'lucide-react';
import { getMexicoCityDateKey } from '../../lib/datetime';
import { roundTargetMoney, SALES_TARGET_BRANCHES } from '../../lib/financeBranchTargets';
import { saveBranchSalesTargets } from '../../services/financeBranchTargetsService';

interface MonthlyTarget {
  id: string;
  month_start: string;
  sales_target_mxn: number;
  chipitlan_target_mxn: number | null;
  aurrera_target_mxn: number | null;
  notes: string | null;
}

interface MonthlyTargetsEditorProps {
  onClose: () => void;
}

const emptyAmounts = { chipitlan_target_mxn: '', aurrera_target_mxn: '' };
const money = new Intl.NumberFormat('es-MX', { style: 'currency', currency: 'MXN' });

export const MonthlyTargetsEditor = ({ onClose }: MonthlyTargetsEditorProps) => {
  const [targets, setTargets] = useState<MonthlyTarget[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string>('');
  const [saving, setSaving] = useState(false);

  const [month, setMonth] = useState(() => getMexicoCityDateKey().slice(0, 7));
  const [amounts, setAmounts] = useState(emptyAmounts);
  const [notes, setNotes] = useState('');
  const [selected, setSelected] = useState<{ month: string; target: MonthlyTarget | null } | null>(null);
  const [saved, setSaved] = useState('');
  const monthReady = Boolean(month && selected?.month === month);
  const legacyTarget = monthReady && selected?.target?.chipitlan_target_mxn == null ? selected?.target : null;
  const total = roundTargetMoney(Number(amounts.chipitlan_target_mxn) + Number(amounts.aurrera_target_mxn));
  const hasBothAmounts = amounts.chipitlan_target_mxn !== '' && amounts.aurrera_target_mxn !== '';

  const loadTargets = async () => {
    setLoading(true);
    try {
      if (!supabase) throw new Error('Supabase no configurado');

      const { data, error: dbError } = await supabase
        .from('monthly_targets')
        .select('*')
        .order('month_start', { ascending: false })
        .limit(12);

      if (dbError) throw dbError;

      setTargets(data || []);
    } catch (err: any) {
      console.error('Error loading targets:', err);
      setError(err.message || 'Error al cargar metas');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => { void loadTargets(); }, []);

  useEffect(() => {
    const client = supabase;
    if (!month || !client) return;
    let active = true;
    setError('');
    const loadMonth = async () => {
      const { data, error } = await client.from('monthly_targets')
        .select('id,month_start,sales_target_mxn,notes,chipitlan_target_mxn,aurrera_target_mxn')
        .eq('month_start', `${month}-01`).maybeSingle();
      if (!active) return;
      if (error) {
        setError(`No se pudo cargar la meta del mes. ${error.message}`);
        return;
      }
      setAmounts({
        chipitlan_target_mxn: data?.chipitlan_target_mxn == null ? '' : String(data.chipitlan_target_mxn),
        aurrera_target_mxn: data?.aurrera_target_mxn == null ? '' : String(data.aurrera_target_mxn),
      });
      setNotes(data?.notes ?? '');
      setSelected({ month, target: data });
    };
    void loadMonth();
    return () => { active = false; };
  }, [month]);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!monthReady || !hasBothAmounts || saving) return;
    setSaving(true);
    setError('');
    setSaved('');

    try {
      const chipitlan = Number(amounts.chipitlan_target_mxn);
      const aurrera = Number(amounts.aurrera_target_mxn);
      if ([chipitlan, aurrera].some(amount => !Number.isFinite(amount) || amount < 0 || roundTargetMoney(amount) !== amount)
        || total > 99_999_999.99) {
        throw new Error('Captura montos válidos en MXN con hasta dos decimales.');
      }
      const target = await saveBranchSalesTargets(`${month}-01`, chipitlan, aurrera, notes || null);
      setSelected({ month, target });
      setSaved(`Meta guardada para ${month}.`);
      await loadTargets();
    } catch (err: any) {
      setError(err.message || 'Error al guardar meta');
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="space-y-6">
      <div className="flex items-center justify-between">
        <div className="flex items-center gap-3">
          <Target size={32} className="text-cc-primary" />
          <h2 className="text-3xl font-bold text-cc-cream">Meta Mensual de Ventas</h2>
        </div>
        <button
          onClick={onClose}
          className="p-2 hover:bg-white/10 rounded-lg transition-colors"
        >
          <X size={24} className="text-cc-text-muted" />
        </button>
      </div>

      {error && (
        <div className="bg-red-500/10 border border-red-500/30 p-4 rounded-lg flex items-start gap-3">
          <AlertCircle size={20} className="text-red-400 flex-shrink-0 mt-0.5" />
          <div>
            <p className="text-red-400 font-medium">Error</p>
            <p className="text-red-300/80 text-sm">{error}</p>
          </div>
        </div>
      )}

      <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
        {/* Form */}
        <div className="bg-cc-surface p-6 rounded-xl border border-white/5">
          <h3 className="text-lg font-bold text-cc-cream mb-4">Configurar Meta</h3>
          <form onSubmit={handleSubmit} className="space-y-4">
            <div>
              <label className="block text-sm font-medium text-cc-text-muted mb-2">
                Mes *
              </label>
              <input
                type="month"
                value={month}
                onChange={(e) => { setSelected(null); setMonth(e.target.value); setSaved(''); }}
                disabled={saving}
                className="w-full bg-black/20 border border-white/10 rounded-lg px-4 py-2 text-cc-text-main focus:ring-2 focus:ring-cc-primary outline-none"
                required
              />
            </div>

            {legacyTarget && <p className="text-sm text-cc-text-muted">Meta global guardada: {money.format(legacyTarget.sales_target_mxn)}. Captura los dos montos para dividir este mes por sucursal.</p>}
            {SALES_TARGET_BRANCHES.map(branch => (
              <label key={branch.code} className="block text-sm font-medium text-cc-text-muted">
                {branch.label} (MXN)
                <input type="number" step="0.01" min="0" max="99999999.99"
                  value={monthReady ? amounts[branch.field] : ''}
                  onChange={(e) => setAmounts({ ...amounts, [branch.field]: e.target.value })}
                  className="mt-2 w-full bg-black/20 border border-white/10 rounded-lg px-4 py-2 text-cc-text-main focus:ring-2 focus:ring-cc-primary outline-none"
                  disabled={!monthReady || saving} required />
                {monthReady && hasBothAmounts && total > 0 && (
                  <span className="mt-1 block text-xs">{(Number(amounts[branch.field]) / total * 100).toFixed(2)}% de la meta total</span>
                )}
              </label>
            ))}
            <p className="text-cc-cream font-semibold">Meta total: {monthReady && hasBothAmounts ? money.format(total) : '—'}</p>

            <div>
              <label className="block text-sm font-medium text-cc-text-muted mb-2">
                Notas
              </label>
              <textarea
                value={monthReady ? notes : ''}
                onChange={(e) => setNotes(e.target.value)}
                disabled={!monthReady || saving}
                className="w-full bg-black/20 border border-white/10 rounded-lg px-4 py-2 text-cc-text-main focus:ring-2 focus:ring-cc-primary outline-none"
                rows={3}
                placeholder="Objetivos, estrategias, etc."
              />
            </div>

            <button
              type="submit"
              disabled={saving || !monthReady || !hasBothAmounts}
              className="w-full flex items-center justify-center gap-2 px-4 py-2 bg-cc-primary text-cc-bg rounded-lg hover:bg-cc-primary/90 transition-colors font-medium disabled:opacity-50"
            >
              <Save size={20} />
              {saving ? 'Guardando...' : 'Guardar Meta'}
            </button>
            {saved && <p role="status" className="text-sm text-green-300">{saved}</p>}
          </form>
        </div>

        {/* Historical Targets */}
        <div className="bg-cc-surface p-6 rounded-xl border border-white/5">
          <h3 className="text-lg font-bold text-cc-cream mb-4">Histórico de Metas</h3>
          {loading ? (
            <div className="text-center text-cc-text-muted py-8">Cargando...</div>
          ) : targets.length === 0 ? (
            <div className="text-center text-cc-text-muted py-8">No hay metas configuradas</div>
          ) : (
            <div className="space-y-2 max-h-96 overflow-y-auto">
              {targets.map((target) => (
                <div key={target.id} className="p-4 bg-black/20 rounded-lg border border-white/5">
                  <div className="flex items-center justify-between mb-1">
                    <span className="text-sm text-cc-text-muted">
                      {new Date(target.month_start).toLocaleDateString('es-MX', { year: 'numeric', month: 'long', timeZone: 'UTC' })}
                    </span>
                    <span className="text-lg font-bold text-cc-primary">
                      ${target.sales_target_mxn.toLocaleString('es-MX')}
                    </span>
                  </div>
                  {target.notes && (
                    <p className="text-xs text-cc-text-muted">{target.notes}</p>
                  )}
                </div>
              ))}
            </div>
          )}
        </div>
      </div>
    </div>
  );
};
