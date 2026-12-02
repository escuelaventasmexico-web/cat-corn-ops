import type { Worksheet } from 'exceljs';
import type { CommissionStatus, SourceType } from '../components/commercialPartners/commissions/commissionTypes';

export interface CommissionExportLine {
  id: string;
  sale_date: string | null;
  earned_date: string;
  folio: string | null;
  partner_name: string | null;
  mode: string | null;
  source_type: SourceType;
  sale_linked: boolean | null;
  product_name: string | null;
  product_variant: string | null;
  product_size: string | null;
  quantity: number | null;
  unit_commission: number | null;
  commission_amount: number;
  status: Exclude<CommissionStatus, 'cancelled'>;
  description: string | null;
}

export interface CommissionExportData {
  seller_name: string | null;
  month_start: string;
  generated_total: number;
  lines: CommissionExportLine[];
}

const MODALITIES: Record<string, string> = {
  comodato: 'Comodato', mayoreo: 'Mayoreo', pieza: 'Venta por pieza', pos: 'Punto de Venta',
};
const STATUSES: Record<CommissionExportLine['status'], string> = {
  pending: 'Pendiente', available: 'Disponible', paid: 'Pagada',
};
const ADJUSTMENTS: Partial<Record<SourceType, string>> = {
  conversion_bonus: 'Bono de conversión', prospect_conversion_bonus: 'Bono por prospecto convertido',
};
const MONEY = '"$"#,##0.00;[Red]-"$"#,##0.00';
const RATE = '"$"#,##0.00##;[Red]-"$"#,##0.00##';
const DATE = 'dd/mm/yyyy';
const asDate = (date: string | null) => date ? new Date(`${date}T00:00:00Z`) : null;

const defineSheet = (sheet: Worksheet, title: string, data: CommissionExportData, columns: Array<[string, number]>) => {
  sheet.getColumn(1).width = 2;
  columns.forEach(([, width], index) => { sheet.getColumn(index + 2).width = width; });
  const heading = sheet.getCell('B2');
  heading.value = title;
  heading.font = { name: 'Helvetica Neue', size: 14, bold: true, color: { argb: 'FF233B50' } };
  sheet.getRow(2).height = 21;
  columns.forEach((_, index) => {
    sheet.getRow(2).getCell(index + 2).border = { bottom: { style: 'thin', color: { argb: 'FF336B87' } } };
  });
  sheet.getCell('B3').value = sheet.name;
  sheet.getCell('B5').value = 'Vendedor';
  sheet.getCell('C5').value = data.seller_name || 'Vendedor';
  sheet.getCell('B6').value = 'Mes de generación';
  sheet.getCell('C6').value = data.month_start.slice(0, 7);
  const headerRow = sheet.getRow(9);
  headerRow.height = 24;
  columns.forEach(([header], index) => {
    const cell = headerRow.getCell(index + 2);
    cell.value = header;
    cell.font = { name: 'Helvetica Neue', size: 10, bold: true, color: { argb: 'FF233B50' } };
    cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFF2F2F2' } };
    cell.alignment = { vertical: 'middle', horizontal: 'center', wrapText: true };
  });
  sheet.views = [{ state: 'frozen', ySplit: 9, showGridLines: false }];
};

export const buildCommissionSalesWorkbook = async (data: CommissionExportData, panelGeneratedTotal: number) => {
  const cents = (amount: number) => Math.round(amount * 100);
  if (new Set(data.lines.map(line => line.id)).size !== data.lines.length ||
      data.lines.reduce((total, line) => total + cents(line.commission_amount), 0) !== cents(data.generated_total) ||
      cents(data.generated_total) !== cents(panelGeneratedTotal)) {
    throw new Error('El detalle no cuadra con el total del panel. Actualiza las comisiones e inténtalo de nuevo.');
  }

  const ExcelJS = (await import('exceljs')).default;
  const workbook = new ExcelJS.Workbook();
  workbook.creator = 'Cat Corn OPS';
  const sales = workbook.addWorksheet('Comisiones por venta');
  const adjustments = workbook.addWorksheet('Ajustes');
  defineSheet(sales, 'Detalle mensual de comisiones', data, [
    ['Fecha de venta', 16], ['Fecha de generación', 20], ['Folio', 38], ['Socio comercial', 26],
    ['Modalidad', 18], ['Producto o presentación', 32], ['Bolsas con comisión', 18],
    ['Comisión del vendedor (MXN)', 25], ['Comisión por bolsa (MXN)', 24], ['Tipo de tarifa', 15], ['Estado', 13],
  ]);
  defineSheet(adjustments, 'Ajustes de comisiones', data, [['Fecha', 20], ['Concepto', 40], ['Importe (MXN)', 17]]);
  sales.getCell('B7').value = 'Comisiones y ajustes generados en el mes';
  sales.getCell('D7').value = Number(data.generated_total);
  sales.getCell('D7').numFmt = MONEY;
  sales.getCell('D7').font = { name: 'Helvetica Neue', size: 10, bold: true };
  sales.getCell('D7').alignment = { horizontal: 'left' };

  for (const line of data.lines) {
    if (!line.sale_linked) {
      const row = adjustments.addRow([null, asDate(line.earned_date),
        line.description || ADJUSTMENTS[line.source_type] || 'Ajuste de comisión', Number(line.commission_amount)]);
      row.getCell(2).numFmt = DATE;
      row.getCell(4).numFmt = MONEY;
      row.alignment = { vertical: 'middle' };
      continue;
    }

    const bags = Number(line.quantity) > 0 ? Number(line.quantity) : null;
    const amount = Number(line.commission_amount);
    const storedRate = line.unit_commission == null ? null : Number(line.unit_commission);
    const rate = storedRate ?? (bags == null ? null : amount / bags);
    const product = [...new Set([line.product_name, line.product_variant, line.product_size].filter(Boolean))].join(' / ');
    const row = sales.addRow([null, asDate(line.sale_date), asDate(line.earned_date), line.folio,
      line.partner_name, MODALITIES[line.mode ?? ''] || line.mode, product || ADJUSTMENTS[line.source_type] || null, bags,
      amount, rate, storedRate != null ? 'Registrada' : rate != null ? 'Promedio' : null, STATUSES[line.status]]);
    row.getCell(2).numFmt = DATE;
    row.getCell(3).numFmt = DATE;
    row.getCell(8).numFmt = Number.isInteger(bags) ? '#,##0' : '#,##0.00##';
    row.getCell(9).numFmt = MONEY;
    row.getCell(10).numFmt = RATE;
    row.alignment = { vertical: 'middle' };
  }
  for (const sheet of [sales, adjustments]) {
    sheet.eachRow((row, rowNumber) => {
      if (rowNumber <= 9) return;
      row.font = { name: 'Helvetica Neue', size: 10 };
      row.height = 14;
    });
    sheet.autoFilter = { from: { row: 9, column: 2 }, to: { row: sheet.rowCount, column: sheet.columnCount } };
  }
  return workbook;
};
