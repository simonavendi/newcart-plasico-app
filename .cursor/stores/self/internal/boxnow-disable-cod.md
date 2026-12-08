# BOX NOW — enable COD (наложен платеж)

**Verify:** http://127.0.0.1:8780/index.html

## Goal

When delivery locker courier is **BOX NOW**, **Наложен платеж** stays selectable (same as Speedy / Еконт автомат).

Hint no longer says COD is unsupported; keeps 48h stay note.

## Change

`syncCodForShipMethod` always enables COD (no boxnow block).

## Verify

```bash
node _verify_boxnow_disable_cod.js
node _verify_locker_cod_speedy_econt.js
```
