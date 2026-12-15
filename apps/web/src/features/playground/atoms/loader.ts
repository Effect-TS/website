import * as Effect from "effect/Effect"
import * as AsyncResult from "effect/reactivity/AsyncResult"
import * as Atom from "effect/reactivity/Atom"
import { Loader, layer as layerLoader } from "../services/loader"

const runtime = Atom.runtime(layerLoader)

export const isLoadedAtom = runtime
  .atom(Effect.service(Loader).pipe(Effect.flatMap((loader) => loader.await)))
  .pipe(Atom.map(AsyncResult.isSuccess))
