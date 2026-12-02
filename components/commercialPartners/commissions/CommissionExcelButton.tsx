import { useState } from 'react';
import { Download } from 'lucide-react';
import { saveAs } from 'file-saver';
import { useAuth } from '../../../contexts/AuthContext';
import { supabase } from '../../../supabase';
import type { CommissionExportData } from '../../../lib/exportCommissionSales';

interface Props {
  selectedSellerId: string | null;
  monthStart: string;
  panelTotal: number | null;
}

export const CommissionExcelButton = ({ selectedSellerId, monthStart, panelTotal }: Props) => {
  const { user, isAdmin } = useAuth();
  const [exporting, setExporting] = useState(false);
  const [error, setError] = useState('');
  const sellerId = isAdmin ? selectedSellerId : user?.id;

  const exportExcel = async () => {
    if (!supabase || !sellerId || panelTotal == null || exporting) return;
    setExporting(true);
    setError('');
    try {
      const { data, error: queryError } = await supabase.rpc('commission_sales_export', {
        p_seller_id: sellerId,
        p_month_start: monthStart,
      });
      if (queryError) throw queryError;
      const result = data as CommissionExportData;
      const { buildCommissionSalesWorkbook } = await import('../../../lib/exportCommissionSales');
      const workbook = await buildCommissionSalesWorkbook(result, panelTotal);
      const bytes = await workbook.xlsx.writeBuffer();
      const name = (result.seller_name || 'vendedor').normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '').replace(/[^a-zA-Z0-9_-]+/g, '-');
      saveAs(new Blob([bytes], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' }),
        `comisiones-${name}-${monthStart.slice(0, 7)}.xlsx`);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'No se pudo exportar el Excel de comisiones.');
    } finally {
      setExporting(false);
    }
  };

  return (
    <div>
      <button type="button" onClick={() => void exportExcel()} disabled={exporting || !sellerId || panelTotal == null}
        className="inline-flex items-center gap-2 rounded-lg bg-cc-primary px-3 py-2 text-sm font-semibold text-cc-bg hover:bg-cc-primary-dark disabled:cursor-not-allowed disabled:opacity-50">
        <Download size={16} />{exporting ? 'Generando Excel…' : 'Exportar Excel'}
      </button>
      {error && <p role="alert" className="mt-2 text-sm text-red-300">{error}</p>}
    </div>
  );
};
