/**
 * Checks the generated API reference pages under `<root>/docs` and resolves
 * to the number of pages checked. Rejects with an error listing the failures.
 */
export declare function verifyApiReferenceLinks(root: string): Promise<number>
