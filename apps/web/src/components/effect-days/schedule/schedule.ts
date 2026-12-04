/**
 * Effect Days 2026 schedule, ported from Mirela Prifti's reference
 * (mirelaprifti/landing@20f2831, EffectDaysSchedulePage.tsx).
 *
 * One entry per slot, start time only: a slot runs until the next one starts.
 * `end` is only set on a day's last slot, to bound the "Now" marker.
 *
 * - session: a talk, a workshop block or a community activity
 * - break: coffee, lunch and the afterparty, set on a tinted row
 * - logistics: doors, closing and venue changes, muted and untinted
 */

import adamRankin from "@/assets/effect-days/adam-rankin.png"
import devinJameson from "@/assets/effect-days/devin-jameson.jpg"
import ericClemmons from "@/assets/effect-days/eric-clemmons.jpg"
import joelHooks from "@/assets/effect-days/joel-hooks.jpg"
import johnDeGoes from "@/assets/effect-days/john-de-goes-stage.png"
import juliaOrtiz from "@/assets/effect-days/julia-ortiz.png"
import juliusMarminge from "@/assets/effect-days/julius-marminge.jpg"
import kitLangton from "@/assets/effect-days/kit-langton.png"
import kyleMistele from "@/assets/effect-days/kyle-mistele.png"
import leonie from "@/assets/effect-days/leonie.jpg"
import maximilian from "@/assets/effect-days/maximilian.png"
import michaelArnaldi from "@/assets/effect-days/michael-arnaldi.png"
import rhysSullivan from "@/assets/effect-days/rhys-sullivan.png"
import samGoodwin from "@/assets/effect-days/sam-goodwin.png"
import maxwellBrown from "@/assets/authors/maxwell_brown.png"

import academind from "@/assets/effect-days/academind.svg"
import alchemy from "@/assets/effect-days/alchemy-lockup.svg"
import anomaly from "@/assets/effect-days/anomaly.svg"
import effectful from "@/assets/effect-days/Effectful-white.svg"
import executor from "@/assets/effect-days/executor-mono.png"
import factory from "@/assets/effect-days/factory-lockup-white.svg"
import novelcrafter from "@/assets/effect-days/novelcrafter.svg"
import ratstack from "@/assets/effect-days/ratstack.svg"
import silk from "@/assets/effect-days/silk.svg"
import t3Code from "@/assets/effect-days/t3-code.svg"
import warp from "@/assets/effect-days/warp.svg"
import ziverge from "@/assets/effect-days/ziverge.svg"
import cloudflare from "@/assets/logos/cloudflare/cloudflare-dark-mode.svg"

import beans from "@/assets/effect-days/food/beans.svg"
import bread from "@/assets/effect-days/food/bread.svg"
import brownie from "@/assets/effect-days/food/brownie.svg"
import coffee from "@/assets/effect-days/food/coffee.svg"
import cookies from "@/assets/effect-days/food/cookies.svg"
import croissant from "@/assets/effect-days/food/croissant.svg"
import dessert from "@/assets/effect-days/food/dessert.svg"
import frolla from "@/assets/effect-days/food/frolla.svg"
import girella from "@/assets/effect-days/food/girella.svg"
import juice from "@/assets/effect-days/food/juice.svg"
import muffinChocolate from "@/assets/effect-days/food/muffin-chocolate.svg"
import muffinVanilla from "@/assets/effect-days/food/muffin-vanilla.svg"
import penne from "@/assets/effect-days/food/penne.svg"
import pizzetta from "@/assets/effect-days/food/pizzetta.svg"
import plumcake from "@/assets/effect-days/food/plumcake.svg"
import pork from "@/assets/effect-days/food/pork.svg"
import quiche from "@/assets/effect-days/food/quiche.svg"
import salad from "@/assets/effect-days/food/salad.svg"
import sfogliatine from "@/assets/effect-days/food/sfogliatine.svg"
import wine from "@/assets/effect-days/food/wine.svg"

export interface Person {
  readonly company: string
  readonly photo: ImageMetadata
}

/* Affiliations as on the reference schedule. */
export const PEOPLE: Record<string, Person> = {
  "Kit Langton": { company: "Anomaly", photo: kitLangton },
  "Adam Rankin": { company: "Warp", photo: adamRankin },
  "Rhys Sullivan": { company: "Executor", photo: rhysSullivan },
  "Julia Ortiz": { company: "silklang.org", photo: juliaOrtiz },
  "Michael Arnaldi": {
    company: "Effectful Technologies",
    photo: michaelArnaldi,
  },
  "John A. De Goes": { company: "Ziverge", photo: johnDeGoes },
  "Maximilian Schwarzmüller": { company: "Academind", photo: maximilian },
  "Leonie Gräßel": { company: "Novelcrafter", photo: leonie },
  "Joel Hooks": { company: "Rat Stack", photo: joelHooks },
  "Sam Goodwin": { company: "Alchemy", photo: samGoodwin },
  "Devin Jameson": { company: "Effectful Technologies", photo: devinJameson },
  "Kyle Mistele": { company: "Factory", photo: kyleMistele },
  "Julius Marminge": { company: "T3 Code", photo: juliusMarminge },
  "Eric Clemmons": { company: "Cloudflare", photo: ericClemmons },
  "Maxwell Brown": { company: "Effectful Technologies", photo: maxwellBrown },
}

export interface CompanyLogo {
  readonly src: ImageMetadata
  /** Set by eye so wordmarks, lockups and short marks read at one size. */
  readonly height: string
  /** Tagged "Main sponsor" under the mark. */
  readonly mainSponsor?: boolean
}

export const COMPANY_LOGOS: Record<string, CompanyLogo> = {
  "silklang.org": { src: silk, height: "h-6" },
  Novelcrafter: { src: novelcrafter, height: "h-5.5" },
  Warp: { src: warp, height: "h-5", mainSponsor: true },
  Executor: { src: executor, height: "h-5" },
  Anomaly: { src: anomaly, height: "h-8" },
  "Rat Stack": { src: ratstack, height: "h-3.5" },
  Factory: { src: factory, height: "h-3.5" },
  Ziverge: { src: ziverge, height: "h-3.5", mainSponsor: true },
  Cloudflare: { src: cloudflare, height: "h-8" },
  Alchemy: { src: alchemy, height: "h-5" },
  Academind: { src: academind, height: "h-10" },
  "T3 Code": { src: t3Code, height: "h-4" },
  "Effectful Technologies": {
    src: effectful,
    height: "h-6.5",
    mainSponsor: true,
  },
}

export interface Dish {
  readonly src: ImageMetadata
  readonly name: string
}

/* The venue's buffet and coffee-break menus. Water, coffee with lunch and the
   trofie served every day aren't pictured separately: the pasta plate leads. */
const dish = {
  pasta: { src: penne, name: "Fresh trofie with pumpkin, sage & Parmigiano" },
  salad: { src: salad, name: "Radicchio, apple & balsamic salad" },
  quiche: { src: quiche, name: "Quiche Lorraine" },
  girella: {
    src: girella,
    name: "Fresh pasta roll with roast ham, cheese fondue & thyme béchamel",
  },
  pork: { src: pork, name: "Cinta senese pork bites" },
  beans: { src: beans, name: "Cannellini beans with sage" },
  bread: { src: bread, name: "Artisan bread" },
  dessert: { src: dessert, name: "Dessert of the day" },
  wine: { src: wine, name: "Tuscan red & white wines" },
} satisfies Record<string, Dish>

const LUNCH = {
  workshop: [
    dish.pasta,
    dish.salad,
    dish.quiche,
    dish.bread,
    dish.dessert,
    dish.wine,
  ],
  conference: [
    dish.pasta,
    dish.salad,
    dish.quiche,
    dish.girella,
    dish.bread,
    dish.dessert,
    dish.wine,
  ],
  community: [
    dish.pasta,
    dish.pork,
    dish.beans,
    dish.bread,
    dish.dessert,
    dish.wine,
  ],
} satisfies Record<string, ReadonlyArray<Dish>>

const coffeeDish = {
  coffee: { src: coffee, name: "Lavazza espresso, cappuccino & tea" },
  croissant: { src: croissant, name: "Mini butter croissants" },
  chocolateMuffin: { src: muffinChocolate, name: "Mini chocolate muffins" },
  vanillaMuffin: { src: muffinVanilla, name: "Mini vanilla muffins" },
  cookies: { src: cookies, name: "Artisan biscuits — butter, cocoa, coconut" },
  pizzetta: { src: pizzetta, name: "Pizzetta with tomato & mozzarella" },
  sfogliatine: { src: sfogliatine, name: "Savoury puff pastries" },
  juice: { src: juice, name: "Orange & pineapple nectar" },
  plumcake: { src: plumcake, name: "Yogurt & cocoa plum cake" },
  brownie: { src: brownie, name: "Dark chocolate brownie" },
  frolla: { src: frolla, name: "Shortbread tea biscuits" },
} satisfies Record<string, Dish>

const COFFEE = {
  morning: [
    coffeeDish.coffee,
    coffeeDish.croissant,
    coffeeDish.chocolateMuffin,
    coffeeDish.cookies,
    coffeeDish.pizzetta,
    coffeeDish.sfogliatine,
    coffeeDish.juice,
  ],
  afternoon: [
    coffeeDish.coffee,
    coffeeDish.plumcake,
    coffeeDish.brownie,
    coffeeDish.frolla,
    coffeeDish.vanillaMuffin,
    coffeeDish.pizzetta,
    coffeeDish.juice,
  ],
} satisfies Record<string, ReadonlyArray<Dish>>

export interface Slot {
  readonly time: string
  readonly end?: string
  readonly kind: "session" | "break" | "logistics"
  readonly title: string
  /** Speaker or host, looked up in `PEOPLE`. */
  readonly person?: string
  /** Short secondary line under the title. */
  readonly detail?: string
  /** A small picture in the portrait slot. */
  readonly emoji?: string
  /** What's served, as a strip of drawings. */
  readonly menu?: ReadonlyArray<Dish>
}

export interface Day {
  readonly id: string
  readonly label: string
  readonly weekday: string
  readonly date: string
  /** ISO date in Livorno, used to light up "today" and "now". */
  readonly iso: string
  /** The program may still change. */
  readonly provisional?: boolean
  readonly slots: ReadonlyArray<Slot>
}

const doorsOpen = (time: string): Slot => ({
  time,
  kind: "logistics",
  title: "Doors open",
  detail: "Check-in & breakfast",
  emoji: "🥐",
})

export const DAYS: ReadonlyArray<Day> = [
  {
    id: "workshop",
    label: "Workshop Day",
    weekday: "Wednesday",
    date: "December 9",
    iso: "2026-12-09",
    slots: [
      doorsOpen("08:30"),
      {
        time: "09:30",
        kind: "session",
        title: "Workshop",
        person: "John A. De Goes",
        detail: "Morning session 1",
      },
      {
        time: "11:00",
        kind: "break",
        title: "Coffee break",
        menu: COFFEE.morning,
      },
      {
        time: "11:30",
        kind: "session",
        title: "Workshop",
        person: "John A. De Goes",
        detail: "Morning session 2",
      },
      { time: "12:45", kind: "break", title: "Lunch", menu: LUNCH.workshop },
      {
        time: "14:15",
        kind: "session",
        title: "Workshop",
        person: "Maxwell Brown",
        detail: "Afternoon session 1",
      },
      {
        time: "15:45",
        kind: "break",
        title: "Coffee break",
        menu: COFFEE.afternoon,
      },
      {
        time: "16:15",
        kind: "session",
        title: "Workshop",
        person: "Maxwell Brown",
        detail: "Afternoon session 2",
      },
      { time: "17:30", end: "18:00", kind: "logistics", title: "Closing" },
    ],
  },
  {
    id: "conference",
    label: "Conference Day",
    weekday: "Thursday",
    date: "December 10",
    iso: "2026-12-10",
    slots: [
      doorsOpen("08:00"),
      {
        time: "09:00",
        kind: "session",
        title: "Opening keynote",
        person: "Kit Langton",
      },
      {
        time: "09:30",
        kind: "session",
        title: "Building Resilient Software for Unpredictable Users",
        person: "Leonie Gräßel",
      },
      {
        time: "10:00",
        kind: "session",
        title: "Scaling Warp on Effect",
        person: "Adam Rankin",
      },
      {
        time: "10:30",
        kind: "session",
        title: "Building an Apps Framework on Effect",
        person: "Rhys Sullivan",
      },
      {
        time: "11:00",
        kind: "break",
        title: "Coffee break",
        menu: COFFEE.morning,
      },
      {
        time: "11:30",
        kind: "session",
        title: "Frontend for Agents & Humans",
        person: "Devin Jameson",
      },
      {
        time: "12:00",
        kind: "session",
        title: "Stop Teaching Your Team Effect",
        person: "Kyle Mistele",
      },
      {
        time: "12:30",
        kind: "session",
        title: "Introducing Shem: Principled Agents & Beyond",
        person: "John A. De Goes",
      },
      { time: "13:00", kind: "break", title: "Lunch", menu: LUNCH.conference },
      {
        time: "14:30",
        kind: "session",
        title: "Effect at Cloudflare",
        person: "Eric Clemmons",
      },
      {
        time: "15:00",
        kind: "session",
        title: "Building Alchemy with Effect",
        person: "Sam Goodwin",
      },
      {
        time: "15:30",
        kind: "session",
        title: "How We Built With CA(F)E: Shipping Fast Without Losing Sleep",
        person: "Maximilian Schwarzmüller",
      },
      {
        time: "16:00",
        kind: "session",
        title: "Your Next Million Users Will Ask Their Agent First",
        person: "Joel Hooks",
      },
      {
        time: "16:30",
        kind: "break",
        title: "Coffee break",
        menu: COFFEE.afternoon,
      },
      {
        time: "17:00",
        kind: "session",
        title: "Code Is Cheap, Attention Isn’t",
        person: "Julius Marminge",
      },
      {
        time: "17:30",
        kind: "session",
        title: "What Remains When AI Changes Everything?",
        person: "Julia Ortiz",
      },
      {
        time: "18:00",
        kind: "session",
        title: "Closing remarks",
        person: "Michael Arnaldi",
      },
      { time: "18:30", kind: "logistics", title: "Venue closes" },
      {
        time: "19:30",
        end: "23:00",
        kind: "break",
        title: "Afterparty",
        emoji: "🎉",
      },
    ],
  },
  {
    id: "community",
    label: "Community Day",
    weekday: "Friday",
    date: "December 11",
    iso: "2026-12-11",
    provisional: true,
    slots: [
      doorsOpen("09:00"),
      { time: "09:45", kind: "session", title: "Project showcase" },
      {
        time: "11:00",
        kind: "break",
        title: "Coffee break",
        menu: COFFEE.morning,
      },
      {
        time: "11:30",
        kind: "session",
        title: "Unconference table discussions",
      },
      { time: "13:00", kind: "break", title: "Lunch", menu: LUNCH.community },
      { time: "14:30", kind: "session", title: "Table takeaways" },
      {
        time: "15:45",
        kind: "break",
        title: "Coffee break",
        menu: COFFEE.afternoon,
      },
      { time: "16:15", kind: "session", title: "Open discussion & networking" },
      { time: "16:45", end: "17:30", kind: "session", title: "Wrap-up" },
    ],
  },
]

export const toMinutes = (time: string): number => {
  const [hours = 0, minutes = 0] = time.split(":").map(Number)
  return hours * 60 + minutes
}

/** Where a slot ends: the next one's start, or its own `end`. */
export const slotEnd = (slots: ReadonlyArray<Slot>, index: number): string => {
  const slot = slots[index]!
  return slots[index + 1]?.time ?? slot.end ?? slot.time
}

/* Which three pictures each break shows, as in the reference: every menu is
   dealt out like a fixed shuffled deck, so breaks sharing a menu show
   different dishes and no dish shows twice in a day. */
const breakPicks = (): Map<string, ReadonlyArray<Dish>> => {
  const shuffle = (menu: ReadonlyArray<Dish>, seed: number) => {
    const order = menu.map((_, index) => index)
    for (let i = order.length - 1; i > 0; i--) {
      seed = (seed * 1103515245 + 12345) % 2147483648
      const j = seed % (i + 1)
      ;[order[i], order[j]] = [order[j]!, order[i]!]
    }
    return order
  }
  const dealt = new Map<ReadonlyArray<Dish>, number>()
  const picks = new Map<string, ReadonlyArray<Dish>>()
  const shownEver = new Set<string>()
  for (const day of DAYS) {
    const shownToday = new Set<string>()
    for (const slot of day.slots) {
      const menu = slot.menu
      if (!menu) continue
      const deck = shuffle(menu, menu.length * 7 + 3)
      const cursor = dealt.get(menu) ?? 0
      /* First pass also skips dishes another day already showed; the second
         fills any gap. */
      const hand: Array<number> = []
      for (const avoidOtherDays of [true, false]) {
        for (let k = 0; hand.length < 3 && k < deck.length; k++) {
          const index = deck[(cursor + k) % deck.length]!
          const { name } = menu[index]!
          if (hand.includes(index) || shownToday.has(name)) continue
          if (avoidOtherDays && shownEver.has(name)) continue
          hand.push(index)
        }
      }
      dealt.set(menu, cursor + 3)
      hand.sort((x, y) => x - y)
      for (const index of hand) {
        shownToday.add(menu[index]!.name)
        shownEver.add(menu[index]!.name)
      }
      picks.set(
        `${day.id}-${slot.time}`,
        hand.map((index) => menu[index]!),
      )
    }
  }
  /* Editorial swap from the reference: Conference and Community Day trade
     lunch pictures. */
  const conferenceLunch = picks.get("conference-13:00")
  const communityLunch = picks.get("community-13:00")
  if (conferenceLunch && communityLunch) {
    picks.set("conference-13:00", communityLunch)
    picks.set("community-13:00", conferenceLunch)
  }
  return picks
}

const BREAK_PICKS = breakPicks()

/** The three drawings a break row shows. */
export const breakPictures = (day: Day, slot: Slot): ReadonlyArray<Dish> =>
  BREAK_PICKS.get(`${day.id}-${slot.time}`) ?? slot.menu?.slice(0, 3) ?? []
