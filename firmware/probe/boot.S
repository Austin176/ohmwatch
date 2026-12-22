# SPDX-License-Identifier: AGPL-3.0-only
# RV64I diagnostic payload for the simulator mailbox only, not a vendor image.
.option norvc
.text
.global _start
_start:
  addi t0, zero, 1
  sw t0, 256(zero)
  lw t1, 260(zero)
  bne t0, t1, failed
  lw t2, 264(zero)
  sw t2, 512(zero)
  lw t3, 512(zero)
  bne t2, t3, failed
  addi t0, zero, 90
  sw t0, 268(zero)
failed:
  ebreak
