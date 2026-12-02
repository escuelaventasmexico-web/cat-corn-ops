export const SALES_TARGET_BRANCHES = [
  { code: 'chipitlan_01', label: 'Chipitlán 01', field: 'chipitlan_target_mxn' },
  { code: 'aurrera_la_luna_02', label: 'Aurrera La Luna 02', field: 'aurrera_target_mxn' },
] as const;

type TargetField = typeof SALES_TARGET_BRANCHES[number]['field'];

export type BranchTargetSnapshot = Record<TargetField, number | null> & {
  sales: Partial<Record<typeof SALES_TARGET_BRANCHES[number]['code'] | 'orders' | 'delivery' | 'other', number>>;
};

export const roundTargetMoney = (value: number) => Math.round(value * 100) / 100;

export const salesTargetProgress = (sales: number, target: number) => ({
  sales, target,
  percentage: target > 0 ? (sales / target) * 100 : null,
  remaining: Math.max(0, roundTargetMoney(target - sales)),
});

export const buildBranchTargetProgress = (snapshot: BranchTargetSnapshot) => {
  if (snapshot.chipitlan_target_mxn == null || snapshot.aurrera_target_mxn == null) return null;
  const branches = SALES_TARGET_BRANCHES.map(branch => ({
    ...branch,
    ...salesTargetProgress(Number(snapshot.sales[branch.code] ?? 0), Number(snapshot[branch.field])),
  }));
  const sales = roundTargetMoney(branches.reduce((sum, branch) => sum + branch.sales, 0));
  const target = roundTargetMoney(branches.reduce((sum, branch) => sum + branch.target, 0));
  return { branches, consolidated: salesTargetProgress(sales, target) };
};
