/**
 * Effect Days 2026 schedule, ported from mirelaprifti/landing@6f4ea6b
 * (EffectDaysSchedulePage.tsx). A slot runs until the next one starts; only a
 * day's last slot sets `end`.
 *
 * - session: a talk, workshop block or community activity
 * - break: coffee, lunch or the afterparty, on a tinted row
 * - logistics: doors, closing and venue changes, muted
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
import cloudflareLight from "@/assets/logos/cloudflare/cloudflare-light-mode.svg"

import beans from "@/assets/effect-days/food/beans.svg"
import bread from "@/assets/effect-days/food/bread.svg"
import brownie from "@/assets/effect-days/food/brownie.svg"
import coffee from "@/assets/effect-days/food/coffee.svg"
import cookies from "@/assets/effect-days/food/cookies.svg"
import croissant from "@/assets/effect-days/food/croissant.svg"
import dessert from "@/assets/effect-days/food/dessert.svg"
import frolla from "@/assets/effect-days/food/frolla.svg"
import juice from "@/assets/effect-days/food/juice.svg"
import muffinChocolate from "@/assets/effect-days/food/muffin-chocolate.svg"
import muffinVanilla from "@/assets/effect-days/food/muffin-vanilla.svg"
import penne from "@/assets/effect-days/food/penne.svg"
import pizzetta from "@/assets/effect-days/food/pizzetta.svg"
import plumcake from "@/assets/effect-days/food/plumcake.svg"
import pork from "@/assets/effect-days/food/pork.svg"
import salad from "@/assets/effect-days/food/salad.svg"
import sfogliatine from "@/assets/effect-days/food/sfogliatine.svg"

export interface Person {
  readonly company: string
  readonly photo: ImageMetadata
}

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
  /** Shows a "Main sponsor" tag beside the mark. */
  readonly mainSponsor?: boolean
  /** Full-colour light-mode artwork, with `src` as the dark-mode one. Marks
   *  without it are shown in one ink that follows the theme. */
  readonly light?: ImageMetadata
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
  Cloudflare: { src: cloudflare, light: cloudflareLight, height: "h-8" },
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

/* Drawings from the venue's menus, three per break as on the reference. */
const dish = {
  pasta: { src: penne, name: "Fresh trofie with pumpkin, sage & Parmigiano" },
  salad: { src: salad, name: "Radicchio, apple & balsamic salad" },
  pork: { src: pork, name: "Cinta senese pork bites" },
  beans: { src: beans, name: "Cannellini beans with sage" },
  bread: { src: bread, name: "Artisan bread" },
  dessert: { src: dessert, name: "Dessert of the day" },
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

export interface Slot {
  readonly time: string
  readonly end?: string
  readonly kind: "session" | "break" | "logistics"
  readonly title: string
  /** Key into `PEOPLE`. */
  readonly person?: string
  readonly detail?: string
  /** Shown in the portrait slot. */
  readonly emoji?: string
  readonly menu?: ReadonlyArray<Dish>
}

export interface Day {
  readonly id: string
  readonly label: string
  readonly weekday: string
  readonly date: string
  /** Livorno date, used to pick today's tab and the "Now" slot. */
  readonly iso: string
  /** Set while the program is unannounced: these start times show faded
   *  behind a "Schedule coming soon" notice instead of the slots. */
  readonly comingSoon?: ReadonlyArray<string>
  readonly slots: ReadonlyArray<Slot>
}

const checkIn = (time: string): Slot => ({
  time,
  kind: "logistics",
  title: "Check-in and coffee",
  emoji: "🥐",
})

const meal = (
  time: string,
  title: "Coffee break" | "Lunch",
  menu?: ReadonlyArray<Dish>,
): Slot => ({
  time,
  kind: "break",
  title,
  ...(menu && { menu }),
})

export const DAYS: ReadonlyArray<Day> = [
  {
    id: "workshop",
    label: "Workshop Day",
    weekday: "Wednesday",
    date: "Dec 9",
    iso: "2026-12-09",
    slots: [
      checkIn("08:30"),
      {
        time: "09:30",
        kind: "session",
        title: "Workshop",
        person: "John A. De Goes",
        detail: "Morning session 1",
      },
      meal("11:00", "Coffee break", [
        dish.chocolateMuffin,
        dish.cookies,
        dish.juice,
      ]),
      {
        time: "11:30",
        kind: "session",
        title: "Workshop",
        person: "John A. De Goes",
        detail: "Morning session 2",
      },
      meal("12:45", "Lunch", [dish.salad, dish.bread, dish.dessert]),
      {
        time: "14:15",
        kind: "session",
        title: "Workshop",
        person: "Maxwell Brown",
        detail: "Afternoon session 1",
      },
      meal("15:45", "Coffee break", [dish.brownie, dish.frolla, dish.pizzetta]),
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
    date: "Dec 10",
    iso: "2026-12-10",
    slots: [
      checkIn("08:30"),
      {
        time: "09:30",
        kind: "session",
        title: "Your Next Million Users Will Ask Their Agent First",
        person: "Joel Hooks",
      },
      {
        time: "10:00",
        kind: "session",
        title: "Building Resilient Software for Unpredictable Users",
        person: "Leonie Gräßel",
      },
      {
        time: "10:30",
        kind: "session",
        title: "Scaling Warp on Effect",
        person: "Adam Rankin",
      },
      meal("11:00", "Coffee break", [
        dish.coffee,
        dish.croissant,
        dish.sfogliatine,
      ]),
      {
        time: "11:30",
        kind: "session",
        title: "Building an Apps Framework on Effect",
        person: "Rhys Sullivan",
      },
      {
        time: "12:00",
        kind: "session",
        title: "Frontend for Agents & Humans",
        person: "Devin Jameson",
      },
      {
        time: "12:30",
        kind: "session",
        title: "Stop Teaching Your Team Effect",
        person: "Kyle Mistele",
      },
      meal("13:00", "Lunch", [dish.pasta, dish.pork, dish.beans]),
      {
        time: "14:30",
        kind: "session",
        title: "Introducing Shem: Principled Agents & Beyond",
        person: "John A. De Goes",
      },
      {
        time: "15:00",
        kind: "session",
        title: "Effect at Cloudflare",
        person: "Eric Clemmons",
      },
      {
        time: "15:30",
        kind: "session",
        title: "Alchemy Domain + Event Storming",
        person: "Sam Goodwin",
      },
      {
        time: "16:00",
        kind: "session",
        title: "How We Built With CA(F)E: Shipping Fast Without Losing Sleep",
        person: "Maximilian Schwarzmüller",
      },
      meal("16:30", "Coffee break", [
        dish.plumcake,
        dish.vanillaMuffin,
        dish.pizzetta,
      ]),
      {
        time: "17:00",
        kind: "session",
        title: "What Remains When AI Changes Everything?",
        person: "Julia Ortiz",
      },
      {
        time: "17:30",
        kind: "session",
        title: "Code Is Cheap, Attention Isn’t",
        person: "Julius Marminge",
      },
      {
        time: "18:00",
        kind: "session",
        title: "Closing remarks",
        person: "Michael Arnaldi",
      },
      {
        time: "18:30",
        kind: "break",
        title: "Break before the afterparty",
        detail:
          "Please step out by 18:30 (6:30 PM) for setup and rejoin us at 19:20 (7:20 PM) for the afterparty.",
      },
      {
        time: "19:20",
        end: "23:30",
        kind: "break",
        title: "Afterparty",
        detail: "Drinks & socialising",
        emoji: "🎉",
      },
    ],
  },
  {
    id: "community",
    label: "Community Day",
    weekday: "Friday",
    date: "Dec 11",
    iso: "2026-12-11",
    slots: [
      checkIn("09:00"),
      { time: "09:45", kind: "session", title: "Community Open Mic" },
      meal("11:00", "Coffee break"),
      {
        time: "11:30",
        kind: "session",
        title: "Code Roast with Tim Smart / Networking",
      },
      meal("13:00", "Lunch"),
      { time: "14:30", kind: "session", title: "Round Table Discussions" },
      meal("15:45", "Coffee break"),
      { time: "16:15", kind: "session", title: "To be announced" },
      { time: "17:00", kind: "logistics", title: "Activities end" },
    ],
  },
]

const parseTime = (time: string) => {
  const [hours = 0, minutes = 0] = time.split(":").map(Number)
  return { hours, minutes }
}

export const toMinutes = (time: string): number => {
  const { hours, minutes } = parseTime(time)
  return hours * 60 + minutes
}

export const slotEnd = (slots: ReadonlyArray<Slot>, index: number): string => {
  const slot = slots[index]!
  return slots[index + 1]?.time ?? slot.end ?? slot.time
}

const format12Parts = (time: string) => {
  const { hours, minutes } = parseTime(time)
  return {
    clock: `${hours % 12 || 12}:${String(minutes).padStart(2, "0")}`,
    period: hours >= 12 ? "PM" : "AM",
  }
}

export const formatTime12 = (time: string): string => {
  const { clock, period } = format12Parts(time)
  return `${clock} ${period}`
}
