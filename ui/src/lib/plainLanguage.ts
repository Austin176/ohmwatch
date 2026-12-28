type Locale = 'zh' | 'en';
type Advice = [whyZh: string, nextZh: string, whyEn: string, nextEn: string];

const states = {
  FAIL: ['已发现明确缺陷。','先回图修改，复查后再打板。','A defect was found.','Fix it and recheck before fabrication.'],
  RISK: ['这里有隐患。','打板前请核对设计和器件要求。','This could cause trouble.','Check the design against part requirements before fabrication.'],
  UNKNOWN: ['资料不足，不能排除问题。','按提示补齐证据后复查。','There is too little evidence to rule out a problem.','Supply the missing information and recheck.'],
  INCOMPLETE: ['资料或检查不完整，只查了部分内容，不能据此判断整板。','核对原理图、制板文件和采集记录后重扫。','Only part of the design was checked. The board verdict is still open.','Check schematics, fabrication files and collection logs, then rescan.'],
  PASS: ['已覆盖的检查项未发现问题。','请确认还有哪些部分没查到。','No issues found in the checks that passed.','Review what was outside their scope.'],
} satisfies Record<string, Advice>;

function localize([zh, nextZh, en, nextEn]: Advice, locale: Locale) {
  return locale === 'zh' ? { why: zh, next: nextZh } : { why: en, next: nextEn };
}

export function plainStatus(state: keyof typeof states, locale: Locale) {
  return localize(states[state], locale);
}

const terms = {
  SCH: ['原理图画出元件应该怎么连。','The schematic shows how parts should connect.'],
  PCB: ['电路板图显示元件放在哪、铜线怎么走。','The board layout shows part positions and copper traces.'],
  CAM: ['制板资料包括各层图形和钻孔等加工信息。','Fabrication data describes board layers and drilling.'],
  Gerber: ['工厂用这组图形文件制作电路板的各层。','These files give the factory a drawing of each board layer.'],
  PDN: ['供电网络是电从电源送到各个元件的路径。','The power distribution network carries power to each part.'],
  SPICE: ['用电路模型估算电压和电流，不是实测。','Circuit models estimate voltages and currents without measuring hardware.'],
  preflight: ['离线预检只估算局部电路的直流工作情况，默认关闭。','Optional offline check of steady voltages and currents in part of the circuit. Off by default.'],
  poweron: ['用设计资料预估通电风险，不会给实物通电。','Estimate startup risks without applying power to hardware.'],
  Via: ['过孔用孔壁上的金属连接不同层的铜线。','A via joins traces on different layers through a metal-lined hole.'],
  Decoupling: ['去耦电容像芯片旁边的小电池，短时补充电流。','A nearby capacitor supplies quick bursts of current to a chip.'],
  Net: ['网络名标出哪些连接点应该接在一起。','A net names points that should be electrically connected.'],
  Designator: ['位号是图上元件的编号，例如 R1。','A designator identifies a part on the drawing, such as R1.'],
};

export function plainTerm(term: keyof typeof terms, locale: Locale) {
  return terms[term][locale === 'zh' ? 0 : 1];
}

const rules: [RegExp, ...Advice][] = [
  [/(?:PCB|GBR)-NET-OPEN|换层.*无过孔|missing via/i,'换层处若缺过孔，上下层铜线就会断开。','沿断点核对走线，确认同一网络换层缺孔后补过孔并复查。','A missing via can leave traces on separate layers disconnected.','Trace the break. Add a via if the same net changes layers there, then recheck.'],
  [/LED-CURRENT-LIMIT|LED.*限流/i,'电流太大可能烧坏 LED。','核对供电和额定电流，按手册选串联电阻或恒流驱动。','Too much current can damage the LED.','Check supply and rated current, then size a series resistor or use a current driver.'],
  [/DECOUPLING|去耦/i,'芯片突然用电时，供电可能不稳。','按手册核对电容容量，靠近电源脚放置并缩短回地路径。','Sudden current demands can disturb the supply.','Check capacitance against the datasheet and keep the capacitor and ground path close to the supply pin.'],
  [/I2C.*(PULL.?UP|上拉)|通信.*上拉/i,'上拉不合适时，通信线可能回不到高电平。','检查已有上拉和供电电压，按总线速度与负载选阻值。','The bus may fail to return high in time.','Check existing pull-ups and voltage, then size resistance for bus speed and load.'],
  [/LDO.*(THERMAL|发热|热耗散)/i,'稳压器会把多余的电能变成热。','用输入输出压差乘负载电流估算发热功率，核对散热条件。','A regulator turns excess power into heat.','Multiply voltage drop by load current and check cooling against the datasheet.'],
  [/LDO.*(DROPOUT|压差)/i,'输入与输出电压太接近时，稳压器可能稳不住。','核对最大负载下手册要求的最小压差和最低输入电压。','The regulator may lack voltage headroom.','Compare minimum input voltage with the dropout required at peak load.'],
  [/POWER-VOLTAGE-RANGE|欠压|过压|UNDER.?VOLT|OVER.?VOLT/i,'供电过低可能重启，过高可能损坏器件。','对照手册核对供电范围和电源设置。','Low voltage can cause resets and high voltage can damage parts.','Compare supply settings with the allowed range.'],
  [/POWER.*SHORT|电源.*短路/i,'电源误接可能导致大电流发热。','通电前核对电源与地的连线，排除意外短接。','A short can draw excessive current.','Check power and ground for unintended connections before powering up.'],
  [/POWER.*FLOAT|电源.*悬空/i,'供电脚悬空可能让器件无法启动。','对照引脚表检查供电连接。','An unconnected supply pin can prevent startup.','Check supply connections against the pinout.'],
  [/NPTH|非镀孔|非金属化孔/i,'没有金属孔壁的孔不能连接铜层。','核对孔用途，需要导电时检查镀孔设置。','An unplated hole cannot join layers.','Check the hole purpose and plating settings.'],
  [/缺.*钻孔|missing drill/i,'缺钻孔资料就无法确认工厂会在哪里打孔。','检查导出的钻孔文件并重新打包。','Missing drill data leaves hole positions uncertain.','Check drill exports and rebuild the archive.'],
  [/SYNC-PCB-GBR-DRILLS/i,'设计图与制板文件的孔位或孔型需要核对。','对比钻孔表、孔位和镀孔设置，重新导出复查。','The layout and drill data need comparison.','Compare drill positions and plating, then re-export and check again.'],
  [/COPPER-CLEARANCE|间距不足/i,'铜线太近可能造成短接。','按板厂最小间距调整走线并复查。','Nearby copper may bridge.','Adjust spacing to the fabricator’s limits and recheck.'],
  [/DATASHEET.*(MISSING|GAP)|缺.*手册|手册缺失/i,'缺少器件资料，无法核对使用条件。','确认完整型号并补充对应的原厂手册。','Part limits cannot be verified without documentation.','Confirm the exact part number and provide its manufacturer datasheet.'],
];

const genericRail: Advice = ['泛名电源网没有标明电压，不能猜是 3.3V 还是 5V。','先确认实际设计电压，再标成 +5V、+3V3 等，或在策略里填写电压。','A generic supply name gives no voltage. Never guess 3.3V or 5V.','Verify the intended voltage, then label the net +5V or +3V3 as appropriate, or set it in policy.'];

export function genericSupply(f: { ruleId: string; nets?: string[] }, state?: string) {
  if (state !== 'UNKNOWN' || !['ELEC-POWER-COVERAGE-NOTICE', 'ELEC-POWER-VOLTAGE-RANGE'].includes(f.ruleId)) return;
  return f.nets?.find(net => /^(?:VCC|VDD|V\+|PWR|VPP)$/i.test(net));
}

export function plainFinding(f: { ruleId: string; title: string; evidence?: string; nets?: string[] }, state: keyof typeof states, locale: Locale) {
  if (state === 'PASS' || state === 'INCOMPLETE') return plainStatus(state, locale);
  if ((f.ruleId === 'GBR-NET-OPEN' || f.ruleId === 'PCB-NET-OPEN') && !/换层断点|缺.*过孔|missing via/i.test(f.title + ' ' + (f.evidence ?? ''))) {
    return localize([
      '图上有分开的铜线，若本应相连，做出的板子就会断路。',
      '先核实两端是否应连通，再查断线或换层缺过孔，修正后重新导出复查。',
      'Separate copper areas would leave an open circuit if they must connect.',
      'Verify the endpoints, check for a broken trace or missing via, then correct and re-export for review.',
    ], locale);
  }
  if (genericSupply(f, state)) {
    return localize(genericRail, locale);
  }
  const match = rules.find(([pattern]) => pattern.test(f.ruleId)) ?? rules.find(([pattern]) => pattern.test(f.title));
  if (!match) return plainStatus(state, locale);
  const [, ...advice] = match;
  return localize(advice, locale);
}

const key = 'ohmwatch.plainLanguageMode';
export function readPlainMode() {
  try { return localStorage.getItem(key) !== 'false'; } catch { return true; }
}
export function savePlainMode(enabled: boolean) {
  try { localStorage.setItem(key, String(enabled)); } catch { /* Session state still works. */ }
}
