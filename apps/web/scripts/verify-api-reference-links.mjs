// main's pull_request_target workflow still calls this after deploying.
import { verifyApiReferenceLinks } from "../src/features/api-reference/link-verification.ts"

const count = await verifyApiReferenceLinks(process.argv[2])
console.log(`Verified API reference links in ${count} generated pages`)
