import { NextResponse } from "next/server";
import { timingSafeEqual } from "node:crypto";
import { getGarminClient } from "@/lib/garmin-upload";
import { listGarminWorkouts } from "@/lib/garmin-workout-library";
import { fetchHevyRoutines } from "@/lib/hevy-routines";
import { routineToGarminWorkout } from "@/lib/garmin-workout";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);
const reply = (body: unknown, status = 200) => NextResponse.json(body, { status, headers: { "Cache-Control": "no-store" } });
const fail = (error: string, status = 400) => reply({ ok: false, error }, status);
function authorized(request: Request): boolean {
  const secret = process.env.COACH_CALENDAR_SECRET;
  if (!secret || secret.length < 32) return false;
  const supplied = request.headers.get("authorization") ?? "";
  const expected = Buffer.from("Bearer " + secret);
  const actual = Buffer.from(supplied);
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}
function validDate(v: unknown): v is string {
  if (typeof v !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(v)) return false;
  const parsed = new Date(v + "T00:00:00Z");
  return Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === v;
}
const today = () => new Intl.DateTimeFormat("en-CA", {timeZone: "America/Toronto", year: "numeric", month: "2-digit", day: "2-digit"}).format(new Date());
const norm = (s: string) => s.normalize("NFKC").replace(/[–—]/g, "-").replace(/\s+/g, " ").trim().toLowerCase();
const int = (v: unknown, min: number, max: number): v is number => typeof v === "number" && Number.isInteger(v) && v >= min && v <= max;
const marker = "[Coach IA calendar v1]";
type Client = Awaited<ReturnType<typeof getGarminClient>>;
async function calendar(client: Client, date: string): Promise<Obj[]> {
  const [year, month] = date.split("-").map(Number);
  const res = await client.connectapi<unknown>(`/calendar-service/year/${year}/month/${month - 1}`);
  if (!isObj(res) || !Array.isArray(res.calendarItems) || !res.calendarItems.every(isObj)) throw new Error("Unexpected calendar response");
  return res.calendarItems;
}
function runPayload(name: string, sport: "running" | "cycling", warmup: number, easy: number, cooldown: number, low: number, high: number) {
  const sportType = { sportTypeId: sport === "running" ? 1 : 2, sportTypeKey: sport };
  const step = (order: number, stepTypeId: number, stepTypeKey: string, seconds: number, targeted = false) => ({
    type: "ExecutableStepDTO", stepOrder: order, stepType: { stepTypeId, stepTypeKey },
    endCondition: { conditionTypeId: 2, conditionTypeKey: "time" }, endConditionValue: seconds,
    targetType: targeted ? { workoutTargetTypeId: 4, workoutTargetTypeKey: "heart.rate.zone" } : { workoutTargetTypeId: 1, workoutTargetTypeKey: "no.target" },
    ...(targeted ? { targetValueOne: low, targetValueTwo: high } : {}),
  });
  return {
    workoutName: name, description: marker, sportType, estimatedDurationInSecs: warmup + easy + cooldown,
    workoutSegments: [{ segmentOrder: 1, sportType, workoutSteps: [
      step(1, 1, "warmup", warmup), step(2, 3, "interval", easy, true), step(3, 2, "cooldown", cooldown),
    ] }],
  };
}

/** Structured running: explicit ordered steps avoid ambiguity around the final recovery. */
function structuredRunPayload(name: string, input: unknown): Obj | null {
  if (!Array.isArray(input) || input.length < 3 || input.length > 50) return null;
  const types: Record<string, number> = { warmup: 1, cooldown: 2, interval: 3, recovery: 4 };
  const steps: Obj[] = [];
  let total = 0;
  for (const item of input) {
    if (!isObj(item) || typeof item.kind !== "string" || !Object.hasOwn(types, item.kind) ||
      !int(item.seconds, 15, 14400) || !isObj(item.target)) return null;
    const t = item.target;
    let target: Obj;
    if (t.kind === "none") {
      target = { targetType: { workoutTargetTypeId: 1, workoutTargetTypeKey: "no.target" } };
    } else if (t.kind === "heart_rate" && int(t.low, 60, 210) && int(t.high, 60, 210) && t.low < t.high) {
      target = { targetType: { workoutTargetTypeId: 4, workoutTargetTypeKey: "heart.rate.zone" },
        targetValueOne: t.low, targetValueTwo: t.high };
    } else if (t.kind === "pace" && int(t.fastSecondsPerKm, 120, 1200) &&
      int(t.slowSecondsPerKm, 120, 1200) && t.fastSecondsPerKm < t.slowSecondsPerKm) {
      // Garmin's pace.zone range is expressed in m/s, faster bound first.
      target = { targetType: { workoutTargetTypeId: 6, workoutTargetTypeKey: "pace.zone" },
        targetValueOne: 1000 / t.fastSecondsPerKm, targetValueTwo: 1000 / t.slowSecondsPerKm };
    } else return null;
    total += item.seconds;
    steps.push({ type: "ExecutableStepDTO", stepOrder: steps.length + 1,
      stepType: { stepTypeId: types[item.kind], stepTypeKey: item.kind },
      endCondition: { conditionTypeId: 2, conditionTypeKey: "time" },
      endConditionValue: item.seconds, ...target });
  }
  if (input[0].kind !== "warmup" || input[input.length - 1].kind !== "cooldown" || total > 14400) return null;
  const sportType = { sportTypeId: 1, sportTypeKey: "running" };
  return { workoutName: name, description: marker + " | structured run v2", sportType,
    estimatedDurationInSecs: total, workoutSegments: [{ segmentOrder: 1, sportType, workoutSteps: steps }] };
}

export async function POST(request: Request) {
  // Dedicated secret, never dashboard credentials or Garmin tokens. No public access.
  if (!authorized(request)) return fail("Unauthorized", 401);
  if (["1", "true", "yes", "on"].includes((process.env.DEMO_MODE ?? "").trim().toLowerCase())) return fail("Demo mode", 403);
  let args: unknown;
  try { const raw = await request.text(); if (raw.length > 8192) return fail("Request too large", 413); args = JSON.parse(raw); }
  catch { return fail("Invalid JSON"); }
  if (!isObj(args)) return fail("Invalid arguments");
  const action = args.action;
  try {
    if (action === "calendar") {
      if (!validDate(args.date)) return fail("Expected date YYYY-MM-DD");
      const client = await getGarminClient();
      const items = await calendar(client, args.date);
      return reply({ ok: true, items });
    }
    if (action === "library") {
      const client = await getGarminClient();
      return reply({ ok: true, workouts: await listGarminWorkouts(client) });
    }
    if (action === "schedule") {
      if (!validDate(args.date) || args.date < today()) return fail("Expected today or a future date in America/Toronto");
      const id = args.workoutId;
      if (typeof id !== "string" || !/^\d{1,18}$/.test(id)) return fail("Expected numeric workoutId as string");
      const client = await getGarminClient();
      const library = await listGarminWorkouts(client);
      const workout = library.find(w => w.id === id);
      if (!workout) return fail("Workout not found in library; refresh library", 404);
      const items = await calendar(client, args.date);
      const planned = items.filter(i => i.date === args.date && typeof i.itemType === "string" && i.itemType.toLowerCase() === "workout");
      if (planned.some(i => String(i.workoutId ?? "") === id || (typeof i.title === "string" && norm(i.title) === norm(workout.name)))) {
        return reply({ ok: true, status: "already_scheduled", workoutId: id, date: args.date });
      }
      if (planned.some(i => typeof i.title !== "string")) return fail("Ambiguous calendar entries; refusing to risk duplicate", 409);
      // No automatic retry: a timeout can occur after Garmin accepted the write.
      const result = await client.post<unknown>(`/workout-service/schedule/${id}`, { date: args.date });
      const after = await calendar(client, args.date);
      const confirmed = after.some(i => i.date === args.date && String(i.itemType).toLowerCase() === "workout" &&
        (String(i.workoutId ?? "") === id || (typeof i.title === "string" && norm(i.title) === norm(workout.name))));
      return reply({ ok: confirmed, status: confirmed ? "scheduled" : "unverified_check_calendar", workoutId: id, date: args.date,
        scheduleId: isObj(result) ? result.workoutScheduleId ?? null : null }, confirmed ? 200 : 502);
    }
    if (action === "create_endurance" || action === "create_strength" || action === "create_structured_run") {
      let payload: Obj;
      if (action === "create_endurance") {
        const { name, sport, warmupSeconds, easySeconds, cooldownSeconds, hrLow, hrHigh } = args;
        if (typeof name !== "string" || !name.trim() || name.length > 80 || (sport !== "running" && sport !== "cycling") ||
          !int(warmupSeconds, 60, 1800) || !int(easySeconds, 60, 14400) || !int(cooldownSeconds, 60, 1800) ||
          !int(hrLow, 60, 210) || !int(hrHigh, 60, 210) || hrLow >= hrHigh) return fail("Invalid endurance workout parameters");
        payload = runPayload(name.trim(), sport, warmupSeconds, easySeconds, cooldownSeconds, hrLow, hrHigh);
      } else if (action === "create_structured_run") {
        if (typeof args.name !== "string" || !args.name.trim() || args.name.length > 80) return fail("Invalid workout name");
        const structured = structuredRunPayload(args.name.trim(), args.steps);
        if (!structured) return fail("Invalid structured run: check step types, durations, targets and warmup/cooldown");
        payload = structured;
      } else {
        if (typeof args.hevyRoutineId !== "string" || !/^[0-9a-f-]{36}$/i.test(args.hevyRoutineId)) return fail("Invalid Hevy routine ID");
        const routine = (await fetchHevyRoutines()).find(r => r.id === args.hevyRoutineId);
        if (!routine || !routine.exercises?.length) return fail("Routine not found or empty", 404);
        // Hevy prescriptions may have rep_range instead of reps; choose midpoint rather than lap-button.
        const normalized = { ...routine, exercises: routine.exercises.map(e => ({ ...e, sets: (e.sets ?? []).map(s => {
          const range = (s as typeof s & { rep_range?: { start?: number | null; end?: number | null } }).rep_range;
          const lo = range?.start, hi = range?.end;
          return s.reps == null && s.duration_seconds == null && typeof lo === "number"
            ? { ...s, reps: Math.round((lo + (typeof hi === "number" ? hi : lo)) / 2) } : s;
        }) })) };
        payload = routineToGarminWorkout(normalized, { weightUnit: "pound" });
        // Do not use the Hevy2Garmin routine marker: its reconciliation owns separate workouts.
        payload.description = marker + " | Hevy routine " + args.hevyRoutineId;
      }
      const name = String(payload.workoutName);
      const client = await getGarminClient();
      const library = await listGarminWorkouts(client);
      const matches = library.filter(w => norm(w.name) === norm(name));
      // Never overwrite an existing workout; surface conflict for explicit inspection.
      if (matches.length) return reply({ ok: false, status: "name_exists_inspect_before_scheduling", matches }, 409);
      const result = await client.post<unknown>("/workout-service/workout", payload);
      if (!isObj(result) || result.workoutId == null) return fail("Creation result unverified; inspect library before retrying", 502);
      return reply({ ok: true, status: "created", workoutId: String(result.workoutId), name });
    }
    return fail("Unknown action");
  } catch {
    // Never return upstream exceptions, headers, secrets or tokens to clients.
    return fail("Garmin/Hevy request failed or result unverified; inspect calendar/library before retrying", 502);
  }
}
