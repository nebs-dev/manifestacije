/**
 * What the basemap is doing, from Leaflet's tile events, so the map can say so
 * instead of sitting blank:
 *
 * - loading: tiles requested, none shown yet;
 * - ready: at least one tile is in (a few failing tiles in a view are left as
 *   gaps, as Leaflet does);
 * - failed: every tile of the view failed, or none arrived in time;
 * - unavailable: no tile URL at all (the browser key was not built in).
 */
export type TilePhase = "loading" | "ready" | "failed" | "unavailable"
export type TileState = { phase: TilePhase; loaded: number; errored: number }
export type TileEvent = "loading" | "tileload" | "tileerror" | "load" | "timeout"

/** How long the first tile may take before the map reports that it cannot load. */
export const TILE_TIMEOUT_MS = 10_000

export function initialTileState(available: boolean): TileState {
  return { phase: available ? "loading" : "unavailable", loaded: 0, errored: 0 }
}

export function tileReducer(state: TileState, event: TileEvent): TileState {
  if (state.phase === "unavailable") return state
  switch (event) {
    case "tileload":
      return { phase: "ready", loaded: state.loaded + 1, errored: state.errored }
    case "tileerror":
      return { ...state, errored: state.errored + 1 }
    case "load":
      // Leaflet fires `load` once every requested tile has loaded or failed.
      return state.loaded === 0 && state.errored > 0 ? { ...state, phase: "failed" } : state
    case "loading":
      // The map moved and asked for tiles again: after a failure, try afresh.
      return state.phase === "failed" ? { phase: "loading", loaded: 0, errored: 0 } : state
    case "timeout":
      return state.loaded === 0 && state.phase === "loading" ? { ...state, phase: "failed" } : state
  }
}
