import { describe, expect, it } from "vitest"
import { initialTileState, tileReducer, type TileEvent } from "./tile-status"

const run = (events: TileEvent[], available = true) => events.reduce(tileReducer, initialTileState(available))

describe("basemap tile status", () => {
  it("starts loading, and is ready as soon as one tile has loaded", () => {
    expect(initialTileState(true).phase).toBe("loading")
    expect(run(["tileload"]).phase).toBe("ready")
  })
  it("is unavailable, and stays so, when there is no tile URL (no key was built in)", () => {
    expect(initialTileState(false).phase).toBe("unavailable")
    expect(run(["loading", "tileload", "load"], false).phase).toBe("unavailable")
  })
  it("fails when every tile of the view failed, but not when only some did", () => {
    expect(run(["tileerror", "tileerror", "load"]).phase).toBe("failed")
    expect(run(["tileload", "tileerror", "load"]).phase).toBe("ready")
  })
  it("keeps waiting while tiles are still on their way", () => {
    expect(run(["loading", "tileerror"]).phase).toBe("loading")
  })
  it("fails on a timeout only when nothing has loaded", () => {
    expect(run(["loading", "timeout"]).phase).toBe("failed")
    expect(run(["tileload", "timeout"]).phase).toBe("ready")
  })
  it("tries again when the map moves after a failure, and recovers", () => {
    const failed = run(["tileerror", "load"])
    expect(failed.phase).toBe("failed")
    const retry = tileReducer(failed, "loading")
    expect(retry.phase).toBe("loading")
    expect(retry.errored).toBe(0)
    expect((["tileload", "load"] as TileEvent[]).reduce(tileReducer, retry).phase).toBe("ready")
  })
})
