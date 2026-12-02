import { useCallback, useEffect, useState } from 'react';
import { Loader2, RefreshCw } from 'lucide-react';
import { supabase } from '../../supabase';

interface PartnerOrderAuthorship {
  order_id: string;
  business_name: string;
  partner_folio: string | null;
  operation_type: 'comodato' | 'mayoreo';
  order_folio: string;
  scheduled_for: string;
  scheduled_at: string;
  created_by_name: string | null;
  status: string;
}

const formatDate = (value: string) => new Intl.DateTimeFormat('es-MX', {
  day: '2-digit', month: 'short', year: 'numeric', timeZone: 'UTC',
}).format(new Date(`${value}T12:00:00Z`));

export const SharedPartnerOrdersAdmin = () => {
  const [orders, setOrders] = useState<PartnerOrderAuthorship[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const loadOrders = useCallback(async () => {
    if (!supabase) return;
    setLoading(true);
    setError(null);
    const { data, error: queryError } = await supabase
      .from('v_partner_order_authorship_admin')
      .select('*')
      .order('scheduled_at', { ascending: false });
    if (queryError) setError(queryError.message);
    else setOrders((data ?? []) as PartnerOrderAuthorship[]);
    setLoading(false);
  }, []);

  useEffect(() => { void loadOrders(); }, [loadOrders]);

  return (
    <div className="rounded-xl border border-white/10 bg-cc-surface">
      <div className="flex items-center justify-between border-b border-white/10 px-5 py-4">
        <div>
          <h2 className="font-semibold text-cc-text-main">Pedidos programados</h2>
          <p className="text-xs text-cc-text-muted">Autoría autenticada de Comodato y Mayoreo.</p>
        </div>
        <button onClick={loadOrders} className="rounded-lg border border-white/10 p-2 text-cc-text-muted hover:text-cc-text-main">
          <RefreshCw size={15} className={loading ? 'animate-spin' : ''} />
        </button>
      </div>
      {error && <p className="m-4 rounded-lg border border-red-500/30 bg-red-500/10 p-3 text-sm text-red-300">{error}</p>}
      {loading ? (
        <div className="flex justify-center py-12"><Loader2 className="animate-spin text-cc-primary" /></div>
      ) : orders.length === 0 ? (
        <p className="py-12 text-center text-sm text-cc-text-muted">No hay pedidos nuevos con autoría registrada.</p>
      ) : (
        <div className="overflow-x-auto">
          <table className="w-full text-sm">
            <thead className="border-b border-white/10 text-left text-xs uppercase tracking-wide text-cc-text-muted">
              <tr>
                <th className="px-4 py-3">Socio</th>
                <th className="px-4 py-3">Folio</th>
                <th className="px-4 py-3">Modalidad</th>
                <th className="px-4 py-3">Fecha programada</th>
                <th className="px-4 py-3">Levantó el pedido</th>
                <th className="px-4 py-3">Estado</th>
              </tr>
            </thead>
            <tbody>
              {orders.map(order => (
                <tr key={`${order.operation_type}-${order.order_id}`} className="border-b border-white/5 text-cc-text-main">
                  <td className="px-4 py-3">
                    <p className="font-medium">{order.business_name}</p>
                    <p className="text-xs text-cc-text-muted">{order.partner_folio ?? 'Sin folio'}</p>
                  </td>
                  <td className="px-4 py-3 font-mono text-xs">{order.order_folio}</td>
                  <td className="px-4 py-3 capitalize">{order.operation_type}</td>
                  <td className="px-4 py-3">{formatDate(order.scheduled_for)}</td>
                  <td className="px-4 py-3">{order.created_by_name ?? 'Sin identificar'}</td>
                  <td className="px-4 py-3"><span className="rounded-full bg-white/10 px-2 py-1 text-xs">{order.status}</span></td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
};
