import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
const mocks = vi.hoisted(() => ({ post: vi.fn(), library: vi.fn() }));
vi.mock("@/lib/garmin-upload", () => ({ getGarminClient: async () => ({ post: mocks.post }) }));
vi.mock("@/lib/garmin-workout-library", () => ({ listGarminWorkouts: mocks.library }));
vi.mock("@/lib/hevy-routines", () => ({ fetchHevyRoutines: vi.fn() }));
vi.mock("@/lib/garmin-workout", () => ({ routineToGarminWorkout: vi.fn() }));
import { POST } from "./route";
const secret = "test-only-secret-01234567890123456789";
const easy = { kind: "none" };
const tempo = { kind: "pace", fastSecondsPerKm: 335, slowSecondsPerKm: 350 };
const steps = [
  { kind: "warmup", seconds: 600, target: easy },
  { kind: "interval", seconds: 360, target: tempo },
  { kind: "recovery", seconds: 180, target: easy },
  { kind: "interval", seconds: 360, target: tempo },
  { kind: "recovery", seconds: 180, target: easy },
  { kind: "interval", seconds: 360, target: tempo },
  { kind: "cooldown", seconds: 360, target: easy },
];
const name = "Thursday Tempo W12";
const request = (body: unknown, token = secret) => new Request("https://example.test/api/coach-calendar", {
  method: "POST", headers: { authorization: "Bearer " + token }, body: JSON.stringify(body),
});
beforeEach(() => {
  vi.stubEnv("COACH_CALENDAR_SECRET", secret);
  vi.stubEnv("DEMO_MODE", "false");
  mocks.post.mockReset().mockResolvedValue({ workoutId: 123 });
  mocks.library.mockReset().mockResolvedValue([]);
});
afterEach(() => vi.unstubAllEnvs());
describe("structured running", () => {
  it("creates seven ordered timed steps and converts pace to m/s", async () => {
    const res = await POST(request({ action: "create_structured_run", name, steps }));
    expect(res.status).toBe(200);
    const [path, payload] = mocks.post.mock.calls[0];
    expect(path).toBe("/workout-service/workout");
    expect(payload.estimatedDurationInSecs).toBe(2400);
    const s = payload.workoutSegments[0].workoutSteps;
    expect(s.map((x: { endConditionValue: number }) => x.endConditionValue)).toEqual(steps.map(x => x.seconds));
    expect(s[1].targetType).toEqual({ workoutTargetTypeId: 6, workoutTargetTypeKey: "pace.zone" });
    expect(s[1].targetValueOne).toBeCloseTo(1000 / 335);
    expect(s[1].targetValueTwo).toBeCloseTo(1000 / 350);
    expect(s[2].stepType.stepTypeKey).toBe("recovery");
  });
  it("rejects reversed pace range before writing", async () => {
    const bad = steps.map((s, i) => i === 1 ? { ...s, target: { ...tempo, fastSecondsPerKm: 360 } } : s);
    expect((await POST(request({ action: "create_structured_run", name, steps: bad }))).status).toBe(400);
    expect(mocks.post).not.toHaveBeenCalled();
  });
  it("refuses existing names and unauthorized requests", async () => {
    mocks.library.mockResolvedValue([{ id: "123", name }]);
    expect((await POST(request({ action: "create_structured_run", name, steps }))).status).toBe(409);
    expect((await POST(request({ action: "create_structured_run", name, steps }, "wrong"))).status).toBe(401);
    expect(mocks.post).not.toHaveBeenCalled();
  });
});
