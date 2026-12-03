/*
 * Стройка: что можно поставить на складе, во что это обойдётся и что от
 * этого меняется. Без React и без словаря — отсюда лобби берёт только
 * решение и цену, а показывает его само.
 *
 * Жило это всё внутри Lobby.tsx вперемешку с рисованием и состоянием
 * панелей, и проверить цену было нечем: кредиты списываются именно тут, а
 * прогон до этого места не доставал. Теперь достаёт — scripts/check-build.
 *
 * Уговор простой: функция либо отказывает и не трогает склад вовсе, либо
 * делает всё и возвращает, сколько списано. Отрицательное списание — это
 * выплата: так возвращает снос.
 */

import {
  G_BASE,
  G_BURNT,
  G_GROUND,
  GRID,
  type Depot,
  type Gun,
  type GunKind,
  type Rect,
  DRONES_PER_CELL,
  applyRect,
  gunKind,
  idx,
  isBuilding,
  buildingParts,
  rectConnects,
  repairRect,
  sanitizeGuns,
  scrapRect,
  touchesBuilding,
  burntCellsIn,
  newCellsIn,
} from "./base";
import {
  netCost,
  BALLOON_COST,
  CELL_COST,
  MIN_BASE_CELLS,
  GUN_COST,
  REPAIR_COST,
  ROCKET_COST,
  SCRAP_REWARD,
  SPRAY_COST,
  TRAP_COST,
  BALLOON_TOP,
  GUN_TOP,
  ROCKET_TOP,
  SPRAY_TOP,
  TRAP_TOP,
  dronePrice,
  priceAt,
} from "./economy";
import type { Levels, Player } from "./player";
import type { Key } from "./i18n/dict";

/**
 * Отказ называет причину ключом словаря: подобрать слова — дело лобби, а
 * решать, можно ли, — наше.
 */
export type BuildResult =
  | { ok: true; spent: number }
  | { ok: false; why: Key; vars?: Record<string, string | number> };

const no = (why: Key, vars?: Record<string, string | number>): BuildResult =>
  ({ ok: false, why, vars });
const done = (spent: number): BuildResult => ({ ok: true, spent });

/** Молча ничего не делаем: клик мимо, повтор по той же клетке и прочее. */
const skip: BuildResult = { ok: true, spent: 0 };

const onMap = (x: number, y: number) => x >= 0 && y >= 0 && x < GRID && y < GRID;

// ---------- цены ----------

/**
 * Во что обойдётся установка этого рода при нынешней прокачке. Одна
 * функция и на кнопку с ценником, и на само списание: раньше это был один
 * и тот же switch, переписанный в двух местах, и цена на кнопке могла
 * разойтись с тем, что спишется.
 */
export function gunCost(levels: Levels, kind: GunKind): number {
  switch (kind) {
    case "net": return netCost(levels.nets);
    case "spray":
      return priceAt(SPRAY_COST, SPRAY_TOP, levels.sprays);
    case "trap":
      return priceAt(TRAP_COST, TRAP_TOP, levels.traps);
    case "rocket":
      return priceAt(ROCKET_COST, ROCKET_TOP, levels.rockets);
    case "balloon":
      return priceAt(BALLOON_COST, BALLOON_TOP, levels.balloons);
    default:
      return priceAt(GUN_COST, GUN_TOP, levels.guns);
  }
}

/** Во что обойдётся полный контейнер дронов. */
export function depotCost(levels: Levels): number {
  return dronePrice(levels.drones) * DRONES_PER_CELL;
}

// ---------- клетки ----------

/** Пристройка одной клетки. Оторванных кусков склада не заводим. */
export function buildOne(p: Player, x: number, y: number, hasBuilding: boolean): BuildResult {
  if (!onMap(x, y)) return skip;
  const i = idx(x, y);
  if (isBuilding(p.cells[i])) return skip;
  if (hasBuilding && !touchesBuilding(p.cells, x, y)) return no("draft.mustBeSolid");
  if (p.credits < CELL_COST) return no("draft.noCredits");

  p.cells[i] = G_BASE;
  p.credits -= CELL_COST;
  return done(CELL_COST);
}

/** Сколько клеток занимает склад — целых и сгоревших. */
const footprint = (cells: Uint8Array) => {
  let n = 0;
  for (let i = 0; i < cells.length; i++) if (cells[i] === G_BASE || cells[i] === G_BURNT) n++;
  return n;
};

/**
 * Снос одной клетки склада — сгоревшей или целой, лишь бы на ней ничего не
 * стояло: SCRAP_REWARD кр во вторсырьё. Меньше стартового склада не
 * сносим — там бесплатные клетки, и их сносили бы и строили заново ради
 * денег. Держит склад вместе — тоже не даём.
 */
export function scrapAt(p: Player, x: number, y: number): BuildResult {
  if (!onMap(x, y)) return skip;
  const i = idx(x, y);
  const was = p.cells[i];
  if (was !== G_BURNT && was !== G_BASE) return skip;
  if (gunOn(p.guns, x, y) || depotOn(p.depots, x, y)) return no("scrap.busy");

  const cells = p.cells.slice();
  cells[i] = G_GROUND;
  if (buildingParts(cells) > buildingParts(p.cells)) return no("scrap.splits");
  if (footprint(p.cells) - 1 < MIN_BASE_CELLS) return no("scrap.tooSmall", { n: MIN_BASE_CELLS });

  // Сетка сносу не мешает: уходит вместе с клеткой по нынешней цене, как
  // и в save_base (nets_gone).
  const net = netOn(p.guns, x, y);
  const gain = SCRAP_REWARD + (net ? netCost(p.levels.nets) : 0);
  if (net) p.guns = p.guns.filter((g) => g !== net);
  p.cells = cells;
  p.credits += gain;
  return done(-gain);
}

/** Ремонт одной сгоревшей клетки. */
export function repairAt(p: Player, x: number, y: number): BuildResult {
  if (!onMap(x, y)) return skip;
  const i = idx(x, y);
  if (p.cells[i] !== G_BURNT) return skip;
  if (p.credits < REPAIR_COST) return no("repair.noCredits");

  const cells = p.cells.slice();
  cells[i] = G_BASE;
  p.cells = cells;
  p.credits -= REPAIR_COST;
  p.stats.cellsRepaired++;
  return done(REPAIR_COST);
}

// ---------- рамка ----------

/** Что выйдет из нынешней рамки: сколько клеток, почём и можно ли вообще. */
export interface DraftPlan {
  /** Сколько клеток изменится: новых, сгоревших под ремонт или под снос. */
  cells: number;
  /** Во что обойдётся. У сноса отрицательная — это выплата. */
  cost: number;
  /** Не разорвёт ли склад и пристраивается ли к нему. */
  connects: boolean;
  /** Снос: в рамке стоит установка или ящик — сносить нельзя, пока не уберёшь. */
  busy: boolean;
  /** Снос оставил бы склад меньше стартового. */
  small: boolean;
}

export type DraftTool = "area" | "repair" | "scrap" | "net";

export function draftPlan(
  p: Player,
  tool: DraftTool,
  rect: Rect | null,
  hasBuilding: boolean
): DraftPlan {
  if (tool === "net") {
    // Есть где натянуть — натягиваем; нет — снимаем, что лежит, с возвратом
    // по нынешней цене. Так же считает save_base: снятая сетка — минус в цене.
    const missing = rect ? netCells(p, rect).length : 0;
    const covered = missing || !rect ? 0 : coveredNets(p, rect).length;
    const price = netCost(p.levels.nets);
    return { cells: missing || covered, cost: (missing - covered) * price, connects: true, busy: false, small: false };
  }
  // Снос берёт любые клетки склада, целые и сгоревшие, по одной цене.
  const scrap = tool === "scrap" && rect ? scrapRect(p.cells.slice(), rect) : null;
  const cells = rect
    ? tool === "area"
      ? newCellsIn(p.cells, rect)
      : scrap
        ? scrap.burnt + scrap.whole
        : burntCellsIn(p.cells, rect)
    : 0;
  // Сетка на сносимых клетках снимается с возвратом по нынешней цене.
  const netRefund = scrap && rect ? coveredNets(p, rect).length * netCost(p.levels.nets) : 0;
  const cost = cells * (tool === "scrap" ? -SCRAP_REWARD : tool === "repair" ? REPAIR_COST : CELL_COST) - netRefund;
  const small = !!scrap && cells > 0 && footprint(p.cells) - cells < MIN_BASE_CELLS;
  const inside = (q: { cx: number; cy: number }) =>
    !!rect && q.cx >= rect.x && q.cx < rect.x + rect.w && q.cy >= rect.y && q.cy < rect.y + rect.h;
  // Сносу мешают установки и ящики; сетка — нет, она уходит вместе с клеткой.
  const busy = tool === "scrap" && (p.guns.some((g) => g.kind !== "net" && inside(g)) || p.depots.some(inside));

  // Ремонт ничего не пристраивает, значит разрывов создать не может. Снос
  // как раз создаёт — ему примеряем результат заранее. Площади надо
  // касаться того, что уже стоит.
  let connects: boolean;
  if (tool === "repair") connects = true;
  else if (tool === "scrap") {
    if (!rect || cells === 0) connects = true;
    else {
      const next = p.cells.slice();
      scrapRect(next, rect);
      // не «один кусок», а «кусков не прибавилось»: склад мог разойтись
      // раньше, и тогда снос не проходил бы нигде
      connects = buildingParts(next) <= buildingParts(p.cells);
    }
  } else connects = rect ? rectConnects(p.cells, rect, hasBuilding) : false;

  return { cells, cost, connects, busy, small };
}

/** Утверждение рамки. Считает по тому же плану, которым рисовался ценник. */
export function applyDraft(
  p: Player,
  tool: DraftTool,
  rect: Rect | null,
  hasBuilding: boolean
): BuildResult {
  if (!rect || rect.w <= 0 || rect.h <= 0) return skip;
  const plan = draftPlan(p, tool, rect, hasBuilding);
  if (plan.busy) return no("scrap.busy");
  if (!plan.connects) return no("draft.mustBeSolid");
  if (plan.small) return no("scrap.tooSmall", { n: MIN_BASE_CELLS });
  if (plan.cost > p.credits) return no("draft.needCredits", { cost: plan.cost });
  if (plan.cells === 0) return skip;

  const cells = p.cells.slice();
  switch (tool) {
    case "net": {
      const missing = netCells(p, rect);
      if (missing.length) p.guns = [...p.guns, ...missing.map((i) => ({ cx: i % GRID, cy: Math.floor(i / GRID), kind: "net" as const }))];
      else { const remove = new Set(coveredNets(p, rect)); p.guns = p.guns.filter((g) => !remove.has(g)); }
      break;
    }
    case "scrap": {
      // Установки и ящики делают рамку занятой (plan.busy); сетка лежит
      // только на целом полу, его и сносим — сетку снимаем вместе с ним.
      const nets = new Set(coveredNets(p, rect));
      if (nets.size) p.guns = p.guns.filter((g) => !nets.has(g));
      scrapRect(cells, rect);
      break;
    }
    case "repair":
      repairRect(cells, rect);
      p.stats.cellsRepaired += plan.cells;
      break;
    default:
      applyRect(cells, rect);
      break;
  }
  p.cells = cells;
  p.credits -= plan.cost;
  return done(plan.cost);
}

// ---------- установки и контейнеры ----------

const gunOn = (guns: Gun[], x: number, y: number) =>
  guns.some((g) => g.kind !== "net" && g.cx === x && g.cy === y);
const depotOn = (depots: Depot[], x: number, y: number) =>
  depots.some((d) => d.cx === x && d.cy === y);

const netOn = (guns: Gun[], x: number, y: number) =>
  guns.find((g) => g.kind === "net" && g.cx === x && g.cy === y);

/**
 * Покупка установки прямо на карте. Сетку на клетке установка вытесняет:
 * сетка уходит по нынешней цене, и списываем только разницу. save_base
 * считает так же — снятая сетка у него возвращается.
 */
export function placeGun(p: Player, x: number, y: number, kind: GunKind): BuildResult {
  if (!onMap(x, y)) return skip;
  if (p.cells[idx(x, y)] !== G_BASE) return no("gun.onlyIntact");
  if (depotOn(p.depots, x, y) || gunOn(p.guns, x, y)) return no("gun.cellBusy");

  const net = netOn(p.guns, x, y);
  const cost = gunCost(p.levels, kind) - (net ? gunCost(p.levels, "net") : 0);
  if (p.credits < cost) return no("gun.noCredits");

  const gun: Gun = kind === "gun" ? { cx: x, cy: y } : { cx: x, cy: y, kind };
  p.guns = [...p.guns.filter((g) => g !== net), gun];
  p.credits -= cost;
  return done(cost);
}

/**
 * Контейнер покупается так же, как пушка: ткнул в свободную клетку — ящик
 * на месте, деньги списаны. Сервер об этом узнаёт отдельно, и если он
 * откажет, лобби откатывает по сохранённому слепку. Сетку не трогаем: она
 * лежит над контейнером и укрывает его.
 */
export function placeDepot(p: Player, x: number, y: number): BuildResult {
  if (!onMap(x, y)) return skip;
  if (p.cells[idx(x, y)] !== G_BASE) return no("depot.onlyIntact");
  if (gunOn(p.guns, x, y)) return no("depot.gunThere");
  if (depotOn(p.depots, x, y)) return skip;

  const cost = depotCost(p.levels);
  if (p.credits < cost) return no("depot.noCredits", { cost });

  p.depots = [...p.depots, { cx: x, cy: y, n: DRONES_PER_CELL }];
  p.credits -= cost;
  return done(cost);
}

// ---------- заливка рамкой ----------

/** Чем заливают рамку: любая установка, кроме сетки, или ящики дронов. */
export type FillKind = Exclude<GunKind, "net"> | "drones";

/** План заливки: куда встанет и почём. Свободных может быть больше, чем по карману. */
export interface FillPlan {
  /** Клетки, куда встанет, по порядку — сверху вниз, слева направо. */
  at: { x: number; y: number }[];
  /** Сколько всё это стоит. */
  cost: number;
  /** Сколько в рамке свободных целых клеток вообще. */
  free: number;
}

/**
 * Что поставится в рамку на нынешние деньги. Клетки идут по строкам, и
 * каждую берём, пока на неё хватает: на клетке с сеткой установка дешевле,
 * так что после первой «не по карману» дальше ещё могут найтись по карману.
 */
export function fillPlan(p: Player, kind: FillKind, rect: Rect | null): FillPlan {
  const plan: FillPlan = { at: [], cost: 0, free: 0 };
  if (!rect) return plan;
  const full = kind === "drones" ? depotCost(p.levels) : gunCost(p.levels, kind);
  const netPrice = gunCost(p.levels, "net");
  for (let y = Math.max(0, rect.y); y < Math.min(GRID, rect.y + rect.h); y++) {
    for (let x = Math.max(0, rect.x); x < Math.min(GRID, rect.x + rect.w); x++) {
      if (p.cells[idx(x, y)] !== G_BASE) continue;
      if (depotOn(p.depots, x, y) || gunOn(p.guns, x, y)) continue;
      plan.free++;
      // Ящик ложится под сетку и её не трогает; установка сетку вытесняет
      // с возвратом — как в placeGun.
      const cost = kind !== "drones" && netOn(p.guns, x, y) ? full - netPrice : full;
      if (plan.cost + cost > p.credits) continue;
      plan.cost += cost;
      plan.at.push({ x, y });
    }
  }
  return plan;
}

/**
 * Заливка рамки: ставит по плану, сколько влезает в кошелёк. В отличие от
 * площади, нехватка денег не отказ — встаёт, на сколько хватило. Отказ —
 * только если не встало ничего.
 */
export function applyFill(p: Player, kind: FillKind, rect: Rect | null): BuildResult & { placed?: number } {
  const plan = fillPlan(p, kind, rect);
  if (plan.free === 0) return skip;
  if (plan.at.length === 0) return no(kind === "drones" ? "depot.noCredits" : "gun.noCredits", { cost: depotCost(p.levels) });
  let spent = 0;
  for (const { x, y } of plan.at) {
    const r = kind === "drones" ? placeDepot(p, x, y) : placeGun(p, x, y, kind);
    if (r.ok) spent += r.spent;
  }
  return { ok: true, spent, placed: plan.at.length };
}

/**
 * Что стоит на клетке, куда роняют, переезжает туда, откуда взяли: перенос
 * на занятую клетку — это обмен местами. Свободная — просто перенос.
 */
function swapInto(p: Player, from: { cx: number; cy: number }, x: number, y: number) {
  p.guns = sanitizeGuns(
    p.guns.map((g) => (g.kind !== "net" && g.cx === x && g.cy === y ? { ...g, cx: from.cx, cy: from.cy } : g))
  );
  p.depots = p.depots.map((d) =>
    d.cx === x && d.cy === y ? { ...d, cx: from.cx, cy: from.cy } : d
  );
}

/** Перенос контейнера: на свободную клетку или обменом с тем, что там стоит. Даром. */
export function moveDepot(
  p: Player,
  from: { cx: number; cy: number },
  x: number,
  y: number
): BuildResult {
  if (!onMap(x, y)) return skip;
  if (x === from.cx && y === from.cy) return skip;
  if (p.cells[idx(x, y)] !== G_BASE) return no("depot.onlyIntact");

  const at = p.depots.findIndex((d) => d.cx === from.cx && d.cy === from.cy);
  if (at < 0) return skip;
  if (netOn(p.guns, from.cx, from.cy) && gunOn(p.guns, x, y)) return no("gun.cellBusy");
  const moving = p.depots[at];
  p.depots = p.depots.filter((_, i) => i !== at);
  swapInto(p, from, x, y);
  p.depots = [...p.depots, { ...moving, cx: x, cy: y }];
  return done(0);
}

/** Перенос установки: на свободную целую клетку или обменом с тем, что там стоит. Даром. */
export function moveGun(
  p: Player,
  from: { cx: number; cy: number; kind: GunKind },
  x: number,
  y: number
): BuildResult {
  if (!onMap(x, y)) return skip;
  if (x === from.cx && y === from.cy) return skip;
  if (p.cells[idx(x, y)] !== G_BASE) return no("gun.onlyIntact");

  const at = p.guns.findIndex(
    (g) => g.cx === from.cx && g.cy === from.cy && gunKind(g) === from.kind
  );
  if (at < 0) return skip;
  if (netOn(p.guns, x, y)) return no("gun.cellBusy");
  const moving = p.guns[at];
  p.guns = p.guns.filter((_, i) => i !== at);
  swapInto(p, from, x, y);
  p.guns = sanitizeGuns([...p.guns, { ...moving, cx: x, cy: y }]);
  return done(0);
}

/** Сетка — слой над пустым целым полом и контейнерами, без установок. */
export function netCells(p: Player, rect: Rect): number[] {
  const occupied = new Set(p.guns.map((g) => idx(g.cx, g.cy)));
  const out: number[] = [];
  for (let y = Math.max(0, rect.y); y < Math.min(GRID, rect.y + rect.h); y++)
    for (let x = Math.max(0, rect.x); x < Math.min(GRID, rect.x + rect.w); x++) {
      const i = idx(x, y);
      if (p.cells[i] === G_BASE && !occupied.has(i)) out.push(i);
    }
  return out;
}

function coveredNets(p: Player, rect: Rect): Gun[] {
  return p.guns.filter((g) => g.kind === "net" && g.cx >= rect.x && g.cy >= rect.y && g.cx < rect.x + rect.w && g.cy < rect.y + rect.h);
}
