// SPDX-License-Identifier: AGPL-3.0-only
// Ground names describe a local reference only. Keep each original net identity.
export const GROUND_NET_RE =
  /^(?:0V?|ISO[_-]?GND|[AD]VSS\d*|VSS[AD]|PGGND\d*|(?:GND|VSS|AGND|DGND|PGND|GNDA|GNDD|CGND|SGND|EGND|HGND|LGND)(?:[_-]?(?:POWER|PWR|SYS|ANA|ANALOG|DIG|DIGITAL|ISO|MAIN|CORE|IO|BAT|BUS|USB|MCU|MOT|MOTOR|CHASSIS|EARTH|\d+))?)$/i;

export const isGroundNet = (net: string): boolean => GROUND_NET_RE.test(net.trim());
