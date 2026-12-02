import { supabase } from '../supabase';
import { roundTargetMoney, type BranchTargetSnapshot } from '../lib/financeBranchTargets';

export const getBranchTargetSnapshot = async (monthStart: string): Promise<BranchTargetSnapshot> => {
  if (!supabase) throw new Error('Supabase no está configurado');
  const { data, error } = await supabase.rpc('finance_month_branch_target_progress', { p_month_start: monthStart });
  if (error) throw error;
  return data as BranchTargetSnapshot;
};

export const saveBranchSalesTargets = async (monthStart: string, chipitlan: number, aurrera: number, notes: string | null) => {
  if (!supabase) throw new Error('Supabase no está configurado');
  const { data, error } = await supabase.from('monthly_targets').upsert({
    month_start: monthStart,
    chipitlan_target_mxn: chipitlan,
    aurrera_target_mxn: aurrera,
    sales_target_mxn: roundTargetMoney(chipitlan + aurrera),
    notes,
  }, { onConflict: 'month_start' }).select().single();
  if (error) throw error;
  return data;
};
