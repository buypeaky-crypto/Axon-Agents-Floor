/**
 * Workers adapter placeholder for the hardened hosted-research transport.
 *
 * Axon's existing adapter validates public DNS answers and pins the upstream
 * socket to the validated IP. Workers fetch() does not expose a per-request
 * socket lookup callback. Until an equivalent pinned-egress transport is
 * implemented and reviewed, owner-granted public research must fail closed.
 */
export async function fetchApprovedPublicPages(
  _urls: string[],
  _allowedHostsInput: readonly string[],
): Promise<string> {
  throw new Error(
    "Hosted public research is disabled on this Worker until DNS-pinned egress is available.",
  );
}
