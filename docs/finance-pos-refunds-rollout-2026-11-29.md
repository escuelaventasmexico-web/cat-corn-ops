# Dinero disponible — devoluciones POS (producción 2026-11-29)

## Lectura previa guardada

La lectura se tomó en Supabase Production sobre noviembre de 2026 antes de
reemplazar `finance_month_available_funds_v2(date)`:

| Componente | Importe |
| --- | ---: |
| Saldo conocido | $17,081.14 |
| Cobros POS brutos | $37,389.00 |
| Cobranza B2B | $1,275.00 |
| Cobros de pedidos | $1,878.00 |
| Gastos pagados | $31,333.86 |
| Pagos de tarjeta | $2,137.00 |

Limitaciones previas: siete devoluciones POS por `$765.00` y dos movimientos
de delivery por `$189.00`. Los demás grupos pendientes estaban en cero.

La consulta directa, deduplicada por `refunds_log.sale_id`, confirmó:

- 7 devoluciones POS en efectivo por `$765.00`;
- Chipitlán 01: 4 devoluciones por `$410.00`;
- Aurrera La Luna 02: 3 devoluciones por `$355.00`.

## Aplicación y lectura posterior

La migración se aplicó manualmente en Supabase SQL Editor y devolvió
`Success. No rows returned`. Se archivó en
`supabase/applied-manually/20261129120000_finance_available_funds_pos_refunds.sql`
con SHA-256
`d950fc3fe7ab63f46b93d2d3038db124769af78961b4df913c4ee335e2598364`.

El verificador de producción confirmó:

| Comprobación | Resultado |
| --- | ---: |
| Cobros POS brutos | $37,389.00 |
| Devoluciones POS aplicadas | −$765.00 |
| Cobros POS netos | $36,624.00 |
| Saldo posterior | $16,316.14 |
| Diferencia sobre los mismos movimientos | −$765.00 |
| Fórmula bruto − devoluciones = neto | `true` |

El desglose posterior del RPC conserva `$410.00` para Chipitlán y `$355.00`
para Aurrera. `refunded_pos_sales` quedó en cero porque las siete devoluciones
ya se aplicaron. La limitación independiente de delivery se conservó en dos
movimientos por `$189.00`.

## Prueba PostgreSQL previa

`npm run test:finance-pos-refunds-postgres` ejecuta la migración real en una
instancia PostgreSQL/WASM aislada. Cubre las siete devoluciones auditadas, un
registro duplicado en `refunds_log`, una salida de efectivo separada, una venta
anulada sin cobro y un reembolso posterior al corte de una venta anterior.

La salida de efectivo se verifica como evidencia separada y no se resta de
nuevo: después de registrarla, el saldo de la prueba permanece en `$16,316.14`.
