import * as Schema from "effect/Schema"
import { assert, test } from "vite-plus/test"
import { Histogram } from "../../../src/features/playground/services/devtools/schema.ts"

const histogram = Schema.toCodecJson(Histogram)
const sample = {
  _tag: "Histogram",
  name: "latency",
  description: "Request latency",
  tags: [],
  state: {
    buckets: [
      [10, 1],
      [null, 2],
    ],
    count: 2,
    min: 5,
    max: 12,
    sum: 17,
  },
} as const

test("round-trips the v3 histogram's unbounded final bucket", () => {
  const decoded = Schema.decodeSync(histogram)(sample)
  assert.deepEqual(decoded.state.buckets, [
    [10, 1],
    [Infinity, 2],
  ])
  assert.deepEqual(Schema.encodeSync(histogram)(decoded), sample)
})

test("rejects non-finite histogram counts", () => {
  assert.throws(() =>
    Schema.decodeSync(histogram)({
      ...sample,
      state: { ...sample.state, count: Infinity },
    }),
  )
})
