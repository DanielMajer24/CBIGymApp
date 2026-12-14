import {
  configured, auth, db, getActiveAthletes, getAthleteTeams, getAssignedSessions,
  getAssignedSessionsInRange, getAssignedSession, getSessionExercises, getWorkout, getWorkoutDetail,
  startWorkout, saveWorkout, getTeamCalendar, getSessionsPage, previewDuplication, duplicateTrainingPeriod,
  getPreviousSets, getExerciseHistory, getWorkoutHistory,
  getWorkoutLogsInRange, getInProgressWorkouts, getCoachProfile,
  verifyAthleteEntryPin, setAthleteEntryPin,
} from "./api.js";
import { athleteFirstName, athleteFullName, athletePickerLabel } from "./names.js";
import { WorkoutSaver } from "./workout-saver.js";

const root = document.querySelector("#app");
const athleteKey = "cbi-athlete-id";
const athleteSessionKey = "cbi-athlete-auth-session";
const athleteAgeGroupKey = "cbi-athlete-age-group";
const coachKey = "cbi-coach-session";
const athleteAgeGroups = ["U12", "U14", "U16", "U18", "U23", "Coaches"];
const state = { athlete: null, athleteTeams: [], athleteAgeGroup: null, athleteSession: null, coachSession: null, coachProfile: null, builder: null, saver: null, saveTimer: null, retryTimer: null, submitting: false, editing: false, savedSets: new Map() };
const SAVE_DEBOUNCE_MS = 600;
const RETRY_MS = 12000;

function esc(value) {
  return String(value ?? "").replace(/[&<>"']/g, (char) => ({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#039;"}[char]));
}
function day() {
  const parts = new Intl.DateTimeFormat("en", {timeZone:"Australia/Brisbane",year:"numeric",month:"2-digit",day:"2-digit"}).formatToParts(new Date());
  const value = Object.fromEntries(parts.filter((part) => part.type !== "literal").map((part) => [part.type,part.value]));
  return value.year + "-" + value.month + "-" + value.day;
}
function addDays(value, amount) { const date = new Date(value + "T00:00:00Z"); date.setUTCDate(date.getUTCDate() + amount); return date.toISOString().slice(0, 10); }
function dayDiff(start, end) { return Math.round((new Date(end + "T00:00:00Z") - new Date(start + "T00:00:00Z")) / 86400000); }
function weekBounds(value) { const date = new Date(value + "T00:00:00Z"); const weekday = (date.getUTCDay() + 6) % 7; return { start: addDays(value, -weekday), end: addDays(value, 6 - weekday) }; }
function dateLabel(value) { return new Intl.DateTimeFormat("en-AU", { weekday:"long", day:"numeric", month:"long" }).format(new Date(value + "T12:00:00")); }
function shortDate(value) { return new Intl.DateTimeFormat("en-AU", { day:"numeric", month:"short" }).format(new Date(value + "T12:00:00")); }
function monthKey(value = day()) { return value.slice(0, 7); }
function validMonth(value) { return /^\d{4}-(0[1-9]|1[0-2])$/.test(value || "") ? value : monthKey(); }
function monthDate(value) { const [year, month] = validMonth(value).split("-").map(Number); return new Date(year, month - 1, 1, 12); }
function isoDate(year, month, date) { return year + "-" + String(month).padStart(2, "0") + "-" + String(date).padStart(2, "0"); }
function monthBounds(value) {
  const start = monthDate(value), year = start.getFullYear(), month = start.getMonth() + 1;
  return { year, month, firstWeekday:(start.getDay() + 6) % 7, days:new Date(year, month, 0).getDate(), start:isoDate(year, month, 1), end:isoDate(year, month, new Date(year, month, 0).getDate()) };
}
function shiftMonth(value, amount) { const date = monthDate(value); date.setMonth(date.getMonth() + amount); return date.getFullYear() + "-" + String(date.getMonth() + 1).padStart(2, "0"); }
function monthLabel(value) { return new Intl.DateTimeFormat("en-AU", { month:"long", year:"numeric" }).format(monthDate(value)); }
function route() {
  const raw = (location.hash || "#today").slice(1);
  const pair = raw.split("?");
  return { path: pair[0], params: new URLSearchParams(pair[1] || "") };
}
function go(path) {
  if (location.hash === "#" + path) render();
  else location.hash = "#" + path;
}
function coachToken() { return state.coachSession?.access_token; }
function athleteToken() { return state.athleteSession?.access_token; }
function numeric(value) { return value === "" || value === null || value === undefined ? null : Number(value); }
function html(parts) { return parts.join(""); }
function validAgeGroup(value) { return athleteAgeGroups.includes(value); }
function teamLabel(team) { return (team?.age_group ? team.age_group + " · " : "") + (team?.name || "Team"); }
// A stable, deterministic colour per team (from its id) so the same team always
// reads the same colour across the calendar and both dashboard session lists.
// teamPaletteInk is the readable text colour for each matching background, same
// pairing approach as --orange-ink/--cyan-ink above.
const teamPalette = ["#f1982d", "#18afe0", "#a780d0", "#fb7185", "#34d399", "#facc15", "#60a5fa", "#f472b6"];
const teamPaletteInk = ["#281405", "#052536", "#1c0f2b", "#330711", "#042d1b", "#241b02", "#071c33", "#330a1f"];
function teamIndex(teamId) {
  let hash = 0;
  for (let i = 0; i < teamId.length; i++) hash = (hash * 31 + teamId.charCodeAt(i)) >>> 0;
  return hash % teamPalette.length;
}
function teamColor(teamId) { return teamPalette[teamIndex(teamId)]; }
function teamInk(teamId) { return teamPaletteInk[teamIndex(teamId)]; }
function teamNamesWithDots(teams) {
  return teams?.length ? teams.map((team) => '<span class="team-dot" style="background:' + teamColor(team.id) + '" aria-hidden="true"></span>' + esc(teamLabel(team))).join(', ') : 'Individual assignments';
}
function toast(message) {
  const old = document.querySelector(".toast");
  if (old) old.remove();
  const node = document.createElement("div");
  node.className = "toast";
  node.textContent = message;
  document.body.append(node);
  setTimeout(() => node.remove(), 3000);
}
function failure(error) {
  console.error(error);
  toast(error.details ? error.message + ": " + error.details : error.message);
}
function athleteNav() {
  const active = route().path;
  return '<nav class="bottom-nav" aria-label="Athlete navigation">' +
    '<a class="' + (active === "today" ? "active" : "") + '" href="#today"><span>◉</span>Today</a>' +
    '<a class="' + (active === "history" ? "active" : "") + '" href="#history"><span>◷</span>History</a>' +
    '<a class="' + (active === "profile" ? "active" : "") + '" href="#profile"><span>◎</span>Profile</a></nav>';
}
function coachNav() {
  const current = route().path;
  return '<nav class="coach-nav" aria-label="Coach navigation">' +
    [["dashboard","Dashboard"],["sessions","Sessions"],["templates","Templates"],["athletes","Athletes"],["exercises","Exercises"]]
      .map((item) => '<a class="' + (current.indexOf("coach/" + item[0]) >= 0 ? "active" : "") + '" href="#coach/' + item[0] + '">' + item[1] + "</a>").join("") + "</nav>";
}
function shell(content, coach) {
  root.innerHTML = '<main class="shell"><header class="topbar">' +
    '<a class="brand" href="#' + (coach ? "coach/dashboard" : "today") + '"><img class="brand-logo" src="./assets/cairns-basketball-logo.png" alt="Cairns Basketball"><span>CBI High Performance</span></a>' +
    (coach ? '<button class="button small ghost" data-action="coach-signout">Sign out</button>' :
      (state.athlete ? '<button class="button small ghost" data-action="change-athlete">' + esc(athleteFirstName(state.athlete)) + '</button>' : '<a class="button small ghost" href="#coach/login">Coach login</a>')) +
    "</header>" + (coach ? coachNav() : "") + content + "</main>" + (coach ? "" : athleteNav());
}
function loading() { root.innerHTML = '<main class="shell"><header class="topbar"><span class="brand"><img class="brand-logo" src="./assets/cairns-basketball-logo.png" alt="Cairns Basketball"><span>CBI High Performance</span></span></header><div class="empty">Loading training…</div></main>'; }
function empty(message) { return '<div class="card empty">' + esc(message) + "</div>"; }
function statusPill(status) {
  const text = status === "completed" ? "Complete" : status === "in_progress" ? "In progress" : "Not started";
  return '<span class="pill ' + (status === "completed" ? "lime" : "") + '">' + text + "</span>";
}
function plan(exercise) {
  const values = [];
  if (exercise.sets) values.push(exercise.sets + " sets");
  if (exercise.prescribed_reps != null) values.push(exercise.prescribed_reps + " reps");
  if (exercise.prescribed_load_kg != null) values.push(exercise.prescribed_load_kg + " kg");
  if (exercise.prescribed_percent != null) values.push(exercise.prescribed_percent + "%");
  if (exercise.target_rpe != null) values.push("RPE " + exercise.target_rpe);
  if (exercise.target_rir != null) values.push(exercise.target_rir + " RIR");
  if (exercise.tempo) values.push("Tempo " + exercise.tempo);
  if (exercise.rest_seconds != null) values.push(exercise.rest_seconds + "s rest");
  return values.map((value) => "<span>" + esc(value) + "</span>").join("");
}
function supersetOptions(selected) {
  const groups = ["", "A", "B", "C", "D", "E", "F"];
  return groups.map((group) => '<option value="' + group + '"' + (group === (selected || "") ? " selected" : "") + ">" + (group ? "Superset " + group : "No superset") + "</option>").join("");
}
function ageGroupOptions(selected, includePlaceholder = false) {
  const options = athleteAgeGroups.map((group) => '<option value="' + group + '"' + (group === selected ? " selected" : "") + ">" + group + "</option>");
  if (includePlaceholder) options.unshift('<option value=""' + (!selected ? " selected" : "") + '>Choose age group</option>');
  return options.join("");
}

async function restoreAthlete() {
  const athleteId = localStorage.getItem(athleteKey);
  if (!athleteId) return;
  const athletes = await getActiveAthletes(athleteToken());
  state.athlete = athletes.find((athlete) => athlete.id === athleteId) || null;
  if (!state.athlete) { localStorage.removeItem(athleteKey); return; }
  state.athleteTeams = await getAthleteTeams(athleteId, athleteToken());
  if (!state.athleteTeams.some((entry) => entry.teams?.age_group === state.athleteAgeGroup)) {
    localStorage.removeItem(athleteKey);
    state.athlete = null;
    state.athleteTeams = [];
  }
}
function storedAthleteSession() {
  try { return JSON.parse(localStorage.getItem(athleteSessionKey) || "null"); } catch { return null; }
}
function saveAthleteSession(session) {
  state.athleteSession = session;
  localStorage.setItem(athleteSessionKey, JSON.stringify(session));
}
async function checkAthleteSession() {
  const ageGroup = localStorage.getItem(athleteAgeGroupKey);
  state.athleteAgeGroup = validAgeGroup(ageGroup) ? ageGroup : null;
  if (!state.athleteAgeGroup) return false;
  state.athleteSession = storedAthleteSession();
  if (!state.athleteSession) return false;
  try {
    if (state.athleteSession.expires_at && state.athleteSession.expires_at * 1000 < Date.now() + 60000) {
      saveAthleteSession(await auth.refresh(state.athleteSession.refresh_token));
    }
    await auth.user(athleteToken());
    return true;
  } catch (error) {
    localStorage.removeItem(athleteSessionKey);
    state.athleteSession = null;
    return false;
  }
}
function clearAthleteAgeGroup() {
  localStorage.removeItem(athleteKey);
  localStorage.removeItem(athleteAgeGroupKey);
  localStorage.removeItem(athleteSessionKey);
  state.athlete = null;
  state.athleteTeams = [];
  state.athleteAgeGroup = null;
  state.athleteSession = null;
}
function athleteAccess(ageGroup, message) {
  if (!validAgeGroup(ageGroup)) {
    shell('<section class="login"><div class="eyebrow">CBI High Performance</div><h1>Choose your group</h1><p class="subtle">Select a training group, enter its four-digit code, then choose your team and profile.</p><div class="stack">' +
      athleteAgeGroups.map((group) => '<button class="list-button" data-action="choose-age-group" data-age-group="' + group + '"><strong>' + group + '</strong><span>›</span></button>').join("") +
      '</div></section>', false);
    return;
  }
  shell('<section class="login card"><div class="eyebrow">' + esc(ageGroup) + ' athlete mode</div><h1>Enter ' + esc(ageGroup) + ' code</h1><p class="subtle">Ask your coach for this age group’s four-digit code.</p>' +
    (message ? '<div class="error-box">' + esc(message) + '</div>' : "") +
    '<form data-form="athlete-access" data-age-group="' + esc(ageGroup) + '" class="stack"><label>' + esc(ageGroup) + ' code<input class="pin-input" name="pin" type="tel" inputmode="numeric" autocomplete="one-time-code" pattern="[0-9]{4}" minlength="4" maxlength="4" required aria-label="Four digit ' + esc(ageGroup) + ' code"></label><button class="button primary full">Continue</button></form><button class="button full ghost" data-action="change-age-group">Choose another age group</button></section>', false);
}
async function athletePickerData() {
  const access = athleteToken();
  if (!validAgeGroup(state.athleteAgeGroup)) throw new Error("Choose an age group first.");
  const [teams, athletes, memberships] = await Promise.all([
    db.list("teams", {select:"id,name,age_group",active:"eq.true",age_group:"eq." + state.athleteAgeGroup,order:"name.asc"}, access),
    getActiveAthletes(access),
    db.list("athlete_teams", {select:"athlete_id,team_id"}, access),
  ]);
  const activeIds = new Set(athletes.map((athlete) => athlete.id));
  const teamIdsWithAthletes = new Set(memberships.filter((entry) => activeIds.has(entry.athlete_id)).map((entry) => entry.team_id));
  return { teams:teams.filter((team) => teamIdsWithAthletes.has(team.id)), athletes, memberships };
}
async function athleteTeamPicker() {
  if (!validAgeGroup(state.athleteAgeGroup)) return athleteAccess();
  const data = await athletePickerData();
  shell('<section class="login"><div class="eyebrow">' + esc(state.athleteAgeGroup) + ' athlete mode</div><h1>Choose your team</h1>' +
    '<p class="subtle">Choose your squad, then select your athlete profile.</p><div class="stack">' +
    data.teams.map((team) => '<button class="list-button" data-action="select-team" data-team="' + esc(team.id) + '"><strong>' + esc(team.name) + "</strong><span>›</span></button>").join("") +
    "</div>" + (!data.teams.length ? empty("No teams have active athletes yet. A coach can add athletes in Coach mode.") : "") +
    '<button class="button full ghost" data-action="change-age-group">Choose another age group</button><p class="right"><a href="#coach/login">Coach login</a></p></section>', false);
}
async function athletePicker(teamId) {
  const data = await athletePickerData();
  const team = data.teams.find((item) => item.id === teamId);
  if (!team) return athleteTeamPicker();
  const athleteIds = new Set(data.memberships.filter((entry) => entry.team_id === team.id).map((entry) => entry.athlete_id));
  const athletes = data.athletes.filter((athlete) => athleteIds.has(athlete.id));
  shell('<section class="login"><div class="eyebrow">' + esc(teamLabel(team)) + '</div><h1>Who are you?</h1>' +
    '<p class="subtle">Choose your profile once. This device will remember it.</p><div class="stack">' +
    athletes.map((athlete) => '<button class="list-button" data-action="select-athlete" data-id="' + esc(athlete.id) + '"><strong>' + esc(athletePickerLabel(athlete, athletes)) + "</strong><span>›</span></button>").join("") +
    "</div>" + (!athletes.length ? empty("No active athletes are assigned to this team yet.") : "") +
    '<button class="button full ghost" data-action="choose-another-team">Choose another team</button><button class="button full ghost" data-action="change-age-group">Choose another age group</button></section>', false);
}
async function athleteToday() {
  if (!state.athlete) return athleteTeamPicker();
  const access = athleteToken();
  const month = validMonth(route().params.get("month"));
  const bounds = monthBounds(month);
  const [assignments, inProgress, calendarAssignments, calendarLogs] = await Promise.all([
    getAssignedSessions(state.athlete.id, day(), access),
    getInProgressWorkouts(state.athlete.id, access),
    getAssignedSessionsInRange(state.athlete.id, bounds.start, bounds.end, access),
    getWorkoutLogsInRange(state.athlete.id, bounds.start, bounds.end, access),
  ]);
  const calendar = calendarSessions(calendarAssignments, calendarLogs);
  const todaySessionIds = new Set(assignments.map((assignment) => assignment.session?.id).filter(Boolean));
  const resumable = inProgress.filter((log) => !todaySessionIds.has(log.session_id));
  const resumeSection = resumable.length
    ? '<section class="card"><h2>Continue training</h2><p class="subtle">You have an unfinished session.</p>' +
      resumable.map((log) => '<button class="list-button" data-action="open-workout" data-log="' + esc(log.id) +
        '"><span><strong>' + esc(log.session_name) + '</strong><br><span class="muted">Started ' + shortDate(log.session_date) +
        '</span></span><span class="pill">Resume</span></button>').join("") + "</section>"
    : "";
  const cards = await Promise.all(assignments.map(async (assignment) => {
    const session = assignment.session;
    const log = await getWorkout(state.athlete.id, session.id, access);
    let action = '<button class="button primary" data-action="start-workout" data-session="' + esc(session.id) + '">Start session</button>';
    if (log?.status === "completed") action = '<button class="button primary" data-action="open-workout" data-log="' + esc(log.id) + '">View / edit results</button>';
    if (log?.status === "in_progress") action = '<button class="button primary" data-action="open-workout" data-log="' + esc(log.id) + '">Resume session</button>';
    return '<article class="card hero"><div class="eyebrow">Today’s session</div><h1><button class="session-title-link" data-action="open-calendar-session" data-session="' + esc(session.id) + '">' + esc(session.name) + '</button></h1>' +
      '<p class="subtle">' + esc(session.description || "Your coach has programmed this session for you.") + "</p>" +
      '<div class="split"><span class="pill">' + (session.estimated_duration_minutes ? "Estimated " + session.estimated_duration_minutes + " min" : "Train well") + "</span>" + action + "</div></article>";
  }));
  const todayBlock = cards.join("") || (resumable.length ? "" : '<article class="card hero"><div class="eyebrow">Today</div><h1>Recovery day</h1><p class="subtle">There is no programmed session assigned to you today.</p></article>');
  shell('<section class="page-head"><div class="eyebrow">' + esc(athleteFirstName(state.athlete)) + "</div><h1>" + dateLabel(day()) + "</h1></section>" +
    todayBlock +
    resumeSection +
    scheduledTrainingsCard(month, calendar, "today") +
    '<section class="card tight"><div class="split"><div><h3>Training history</h3><p class="subtle">Review your completed sessions.</p></div><a href="#history">History ›</a></div></section>', false);
}
function fields(exercise) {
  if (exercise.tracking_type === "weight_reps") return [{key:"load_kg",label:"kg",step:"0.5",min:"0"},{key:"reps",label:"reps",step:"0.5",min:"0"}];
  if (exercise.tracking_type === "reps_only") return [{key:"reps",label:"reps",step:"0.5",min:"0"}];
  if (exercise.tracking_type === "duration") return [{key:"duration_seconds",label:"seconds",step:"0.01",min:"0"}];
  if (exercise.tracking_type === "distance") return [{key:"distance_m",label:"metres",step:"0.01",min:"0"}];
  if (exercise.tracking_type === "height") return [{key:"height_cm",label:"cm",step:"0.1",min:"0"}];
  if (exercise.tracking_type === "power") return [{key:"power_watts",label:"watts",step:"1",min:"0"}];
  return [{key:"value",label:exercise.custom_unit || "result",step:"0.1",min:"0"}];
}
function draftStore(logId) {
  try { return JSON.parse(localStorage.getItem("cbi-drafts-" + logId) || "{}"); } catch { return {}; }
}
function startingValue(exercise, field) {
  if (field === "load_kg") return exercise.prescribed_load_kg ?? "";
  if (field === "reps") return exercise.prescribed_reps ?? "";
  return "";
}
function formattedSet(set, kind) {
  let result = "";
  if (kind === "weight_reps") result = (set.load_kg ?? "—") + " kg × " + (set.reps ?? "—");
  else if (kind === "reps_only") result = (set.reps ?? "—") + " reps";
  else if (kind === "duration") result = (set.duration_seconds ?? "—") + " sec";
  else if (kind === "distance") result = (set.distance_m ?? "—") + " m";
  else if (kind === "height") result = (set.height_cm ?? "—") + " cm";
  else if (kind === "power") result = (set.power_watts ?? "—") + " W";
  else result = set.value ?? "—";
  return result + (set.rpe != null ? " @" + set.rpe : "");
}
function supersetMark(group) {
  const label = String(group || "").trim().slice(0, 1).toUpperCase();
  if (!label) return "";
  const tones = { A:"tone-a", B:"tone-b", C:"tone-c", D:"tone-d", E:"tone-e", F:"tone-f" };
  return '<span class="superset-mark ' + (tones[label] || "tone-a") + '" title="Superset ' + esc(label) + '" aria-label="Superset ' + esc(label) + '">' + esc(label) + "</span>";
}
function setInput(exercise, setNumber, logId, disabled) {
  const saved = exercise.setLogs.find((entry) => entry.set_number === setNumber) || {};
  const draft = disabled ? {} : draftStore(logId)[exercise.id + ":" + setNumber] || {};
  const value = { ...saved, ...draft };
  const fieldList = fields(exercise);
  return '<div class="number-row" style="--fields:' + fieldList.length + '" data-set-row data-log="' + esc(logId) + '" data-exercise="' + esc(exercise.id) + '" data-number="' + setNumber + '">' +
    '<div class="set-number">' + setNumber + "</div>" + fieldList.map((field) =>
      '<label><span class="field-label">' + esc(field.label) + '</span><input data-set-input data-field="' + field.key + '" type="number" inputmode="decimal" min="' + field.min + '"' +
      (field.max ? ' max="' + field.max + '"' : "") + ' step="' + field.step + '" value="' + esc(field.key in value ? value[field.key] ?? "" : disabled || state.saver?.log.status === "completed" ? "" : startingValue(exercise, field.key)) + '"' +
      (disabled ? " disabled" : "") + ' aria-label="Set ' + setNumber + " " + esc(field.label) + '"></label>').join("") + "</div>";
}
function exerciseCard(exercise, previous, logId, done) {
  const prior = previous.length ? previous.map((entry) => '<div class="previous-line"><span>Set ' + entry.set_number + "</span><span>" + formattedSet(entry, exercise.tracking_type) + "</span></div>").join("") : "<p>No previous completed result.</p>";
  const rows = Array.from({length:exercise.sets}, (_, index) => setInput(exercise, index + 1, logId, done)).join("");
  return '<article class="card exercise-card"><div class="exercise-top"><div><div class="eyebrow">Exercise ' + exercise.position + '</div><h2 class="exercise-title">' + esc(exercise.exercise_name) + "</h2></div>" +
    supersetMark(exercise.superset_group) +
    '<button class="button small ghost" data-action="copy-previous" data-exercise="' + esc(exercise.id) + '"' + (done ? " disabled" : "") + ">Same as previous</button></div>" +
    '<div class="prescription">' + plan(exercise) + "</div>" + (exercise.coach_notes ? '<p class="notice">' + esc(exercise.coach_notes) + "</p>" : "") +
    (exercise.instructions ? '<p class="subtle">' + esc(exercise.instructions) + "</p>" : "") +
    (exercise.video_url ? '<p><a target="_blank" rel="noreferrer" href="' + esc(exercise.video_url) + '">View exercise demo ↗</a></p>' : "") +
    '<div class="history"><details><summary>Last time' + (previous.length ? " · " + shortDate(previous[0].session_date) : "") + "</summary>" + prior + '</details><button class="button small ghost" data-action="exercise-history" data-library-exercise="' + esc(exercise.exercise_id || "") + '">View history</button></div><div class="divider"></div><div class="field-label">Today</div>' + rows + "</article>";
}
function workoutCards(exercises, previous, logId, done) {
  let lastGroup = null;
  return exercises.map((exercise, index) => {
    const header = exercise.superset_group && exercise.superset_group !== lastGroup
      ? '<div class="eyebrow superset-heading">Superset ' + esc(exercise.superset_group) + ' · complete each exercise, then rest</div>' : "";
    lastGroup = exercise.superset_group || null;
    return header + exerciseCard(exercise, previous[index], logId, done);
  }).join("");
}
async function athleteWorkout(logId) {
  clearTimeout(state.saveTimer);
  stopRetryLoop();
  if (state.saver) await state.saver.queue;
  const access = athleteToken();
  const workout = await getWorkoutDetail(logId, access);
  if (workout.log.athlete_id !== state.athlete?.id) throw new Error("Select the athlete who owns this workout.");
  const previous = await Promise.all(workout.exercises.map((exercise) => getPreviousSets(state.athlete.id, exercise.exercise_id, logId, access).catch(() => [])));
  const done = workout.log.status === "completed";
  state.editing = done && route().params.get("edit") === "1";
  state.savedSets = new Map(workout.exercises.flatMap(exercise => exercise.setLogs.map(set => [exercise.id + ':' + set.set_number, set])));
  state.saver = new WorkoutSaver(workout.log, {storage:localStorage, status:(...args) => { if (currentLogId() === logId) saveStatus(...args); }, save:async (...args) => {
    // Refresh once when needed during long workouts, not once per set.
    if (state.athleteSession?.expires_at * 1000 < Date.now() + 60000) saveAthleteSession(await auth.refresh(state.athleteSession.refresh_token));
    return saveWorkout(...args, athleteToken());
  }});
  const head = '<section class="page-head"><div class="split"><div><div class="eyebrow">' + (done ? "Completed session" : "Training now") + "</div><h1>" + esc(workout.log.session_name) + '</h1></div><span id="save-status" role="status" class="status saved">Saved ✓</span></div><p class="subtle">' + dateLabel(workout.log.session_date) + (workout.log.estimated_duration_minutes ? " · " + workout.log.estimated_duration_minutes + " min" : "") + '</p><div id="save-error" class="error-box hidden" role="alert"></div></section>';
  let foot = '<button class="button primary full" data-action="finish-workout" data-log="' + esc(logId) + '">Finish session</button>';
  if (done) foot = state.editing
    ? '<button class="button primary full" data-action="finish-workout" data-log="' + esc(logId) + '">Save changes</button>'
    : '<article class="card hero"><div class="eyebrow">Session complete ✓</div><h1>Great work.</h1><p class="subtle">Your results are saved. You can reopen and edit them here.</p><button class="button primary full" data-action="edit-results" data-log="' + esc(logId) + '">Edit results</button></article>';
  shell(head + workoutCards(workout.exercises, previous, logId, done && !state.editing) + foot, false);
  // Remember rendered values so focus/blur alone never records untouched sets.
  document.querySelectorAll('[data-set-row]').forEach(row => { row.dataset.lastValue = JSON.stringify(readSetRow(row)); });
  if (outstandingDrafts(logId).length) {
    if (done) saveStatus('Unsaved edits on this device — choose Edit results to save them.', 'saving');
    else pushDrafts().catch(() => {});
  }
}
async function athleteHistory() {
  if (!state.athlete) return athleteTeamPicker();
  const sessions = await getWorkoutHistory(state.athlete.id, athleteToken());
  shell('<section class="page-head"><div class="eyebrow">' + esc(athleteFirstName(state.athlete)) + '</div><h1>Training history</h1><p class="subtle">Review or edit your results. The original programme is preserved.</p></section>' +
    (sessions.map((log) => '<button class="list-button" data-action="open-workout" data-log="' + esc(log.id) + '"><span><strong>' + esc(log.session_name) + "</strong><br><span class=\"muted\">" + shortDate(log.session_date) + (log.session_rpe != null ? " · RPE " + log.session_rpe : "") + '</span></span><span class="pill lime">View</span></button>').join("") || empty("Finish a session and it will appear here.")), false);
}
const sessionTypes = ["strength", "power", "conditioning", "recovery", "court"];
function inferredSessionType(session) {
  const text = ((session?.name || session?.session_name || "") + " " + (session?.description || session?.session_description || "")).toLowerCase();
  if (/(power|speed|plyo|jump|sprint)/.test(text)) return "power";
  if (/(condition|engine|aerobic|bike|fitness|metcon)/.test(text)) return "conditioning";
  if (/(recover|mobility|rehab|prehab|restore)/.test(text)) return "recovery";
  if (/(skill|court|shoot|basketball|game)/.test(text)) return "court";
  return "strength";
}
function sessionType(session) {
  return sessionTypes.includes(session?.session_type) ? session.session_type : inferredSessionType(session);
}
function toneLabel(tone) {
  return { strength:"Strength", power:"Power / speed", conditioning:"Conditioning", recovery:"Recovery", court:"Court / skills" }[tone] || "Training";
}
function sessionTypeOptions(selected) {
  const type = sessionType({session_type:selected});
  return sessionTypes.map((value) => '<option value="' + value + '"' + (value === type ? " selected" : "") + '>' + toneLabel(value) + "</option>").join("");
}
function calendarStatus(log, sessionDate) {
  if (log?.status === "completed") return "Complete";
  if (log?.status === "in_progress") return "In progress";
  return sessionDate > day() ? "Upcoming" : "Planned";
}
function calendarItem(session, log, item = {}) {
  const display = log ? {...session, name:log.session_name || session.name, session_type:log.session_type || session.session_type} : session;
  const tone = sessionType(display), status = calendarStatus(log, session.session_date);
  const teamNames = item.teams?.map(teamLabel).join(', ') || 'Individual assignments'; // plain text for the aria-label
  // Coach pills are coloured by (primary) team, not session type — the type is still
  // shown via the type legend/colour for the athlete-facing calendar, which is
  // unaffected. A session with no team (individual assignments) falls back to a
  // neutral chip colour, same as the rest of the app's neutral ".pill" chips.
  const primaryTeam = item.teams?.[0];
  const toneClass = item.coach ? '' : ' tone-' + tone;
  const boxStyle = item.coach ? ' style="background:' + (primaryTeam ? teamColor(primaryTeam.id) : '#382949') + ';border-color:' + (primaryTeam ? teamColor(primaryTeam.id) : '#382949') + ';color:' + (primaryTeam ? teamInk(primaryTeam.id) : '#e8deef') + '"' : '';
  return '<button class="calendar-session' + toneClass + '"' + boxStyle + ' data-action="' + (item.coach ? 'review-session' : 'open-calendar-session') + '" data-session="' + esc(session.id) + '"' + (log ? ' data-log="' + esc(log.id) + '"' : "") + ' aria-label="Open ' + esc(display.name) + (item.coach ? ' · ' + esc(teamNames) : '') + ' on ' + esc(dateLabel(session.session_date)) + '"><span class="calendar-session-title">' + esc(display.name) + '</span>' + (item.coach ? '<span class="calendar-team">' + teamNamesWithDots(item.teams) + '</span>' : '<span class="calendar-session-status">' + esc(status) + '</span>') + '</button>';
}
function calendarGrid(month, sessions) {
  const bounds = monthBounds(month), byDate = new Map();
  sessions.forEach((item) => {
    const entries = byDate.get(item.session.session_date) || [];
    entries.push(item);
    byDate.set(item.session.session_date, entries);
  });
  const cellCount = Math.ceil((bounds.firstWeekday + bounds.days) / 7) * 7;
  const cells = Array.from({ length:cellCount }, (_, index) => {
    const date = index - bounds.firstWeekday + 1;
    if (date < 1 || date > bounds.days) return '<div class="calendar-day outside" aria-hidden="true"></div>';
    const iso = isoDate(bounds.year, bounds.month, date), items = byDate.get(iso) || [];
    return '<section class="calendar-day' + (iso === day() ? " is-today" : "") + '"><div class="calendar-date"><span>' + date + '</span>' + (items.length > 1 ? '<span class="calendar-count">' + items.length + '</span>' : "") + '</div><div class="calendar-events">' + items.map((item) => calendarItem(item.session, item.log, item)).join("") + "</div></section>";
  }).join("");
  return '<div class="calendar-weekdays" aria-hidden="true">' + ["Mon","Tue","Wed","Thu","Fri","Sat","Sun"].map((name) => '<span>' + name + "</span>").join("") + '</div><div class="calendar-grid" role="grid" aria-label="' + esc(monthLabel(month)) + ' training calendar">' + cells + "</div>";
}
function calendarSessions(assignments, logs) {
  const logsBySession = new Map(logs.filter((log) => log.session_id).map((log) => [log.session_id, log]));
  const sessions = assignments.map((assignment) => ({ session:assignment.session, log:logsBySession.get(assignment.session.id) || null }));
  const assignedSessionIds = new Set(sessions.map((item) => item.session.id));
  logs.filter((log) => !assignedSessionIds.has(log.session_id)).forEach((log) => sessions.push({ session:{ id:log.session_id, name:log.session_name, description:"", session_type:log.session_type, session_date:log.session_date }, log }));
  return sessions;
}
function scheduledTrainingsCard(month, sessions, routeName, teams) {
  // teams is only passed for the coach dashboard — the athlete profile reuses this same
  // card and has no use for a team-colour key, since an athlete only ever sees their own.
  // Coach pills are coloured by team now (see calendarItem), not session type, so the
  // type legend would be misleading there; it still applies to the unchanged athlete view.
  const isCoachView = Array.isArray(teams);
  const typeLegend = isCoachView ? '' : '<div class="calendar-legend"><span class="legend-item tone-strength">Strength</span><span class="legend-item tone-power">Power</span><span class="legend-item tone-conditioning">Conditioning</span><span class="legend-item tone-recovery">Recovery</span><span class="legend-item tone-court">Court</span></div>';
  const teamLegend = teams?.length ? '<div class="calendar-legend team-legend">' + teams.map((team) => '<span class="legend-item"><span class="team-dot" style="background:' + teamColor(team.id) + '" aria-hidden="true"></span>' + esc(teamLabel(team)) + '</span>').join('') + '</div>' : '';
  return '<section class="card calendar-card"><div class="calendar-header"><div><div class="eyebrow">' + esc(monthLabel(month)) + '</div><h2>Scheduled trainings</h2><p class="subtle">Tap any workout to view its program or resume it.</p></div><div class="calendar-controls"><button class="button small ghost icon-button" data-action="calendar-prev" data-calendar-route="' + esc(routeName) + '" aria-label="Previous month">←</button><button class="button small ghost icon-button" data-action="calendar-next" data-calendar-route="' + esc(routeName) + '" aria-label="Next month">→</button></div></div>' + typeLegend + teamLegend + calendarGrid(month, sessions) + (sessions.length ? "" : '<p class="subtle calendar-empty">No sessions assigned for this month.</p>') + '</section>';
}
async function athleteSessionPreview(sessionId) {
  if (!state.athlete) return athleteTeamPicker();
  const access = athleteToken();
  const [assignment, log] = await Promise.all([
    getAssignedSession(state.athlete.id, sessionId, access),
    getWorkout(state.athlete.id, sessionId, access),
  ]);
  if (log) return go("workout/" + log.id);
  if (!assignment?.session) throw new Error("This session is not assigned to the selected athlete.");
  const session = assignment.session, exercises = await getSessionExercises(session.id, access);
  const isFuture = session.session_date > day();
  const type = sessionType(session);
  shell('<section class="page-head"><a class="back-link" href="#profile">← Training calendar</a><div class="eyebrow">' + esc(dateLabel(session.session_date)) + '</div><h1>' + esc(session.name) + '</h1><p class="subtle">' + esc(session.description || "Your coach has programmed this session for you.") + '</p><span class="session-type tone-' + type + '">' + esc(toneLabel(type)) + '</span></section><section class="card"><div class="split"><h2>Program</h2><span class="pill">' + (session.estimated_duration_minutes ? esc(session.estimated_duration_minutes) + " min" : "Scheduled") + '</span></div>' + (exercises.map((exercise) => '<div class="preview-exercise"><span>' + esc(exercise.exercise_name) + '</span><span class="prescription">' + plan(exercise) + '</span></div>').join("") || '<p class="subtle">Your coach has not added exercises yet.</p>') + '</section>' + (isFuture ? '<article class="card calendar-note"><h2>Scheduled</h2><p class="subtle">This session will be ready to start on ' + esc(dateLabel(session.session_date)) + '.</p></article>' : '<button class="button primary full" data-action="start-workout" data-session="' + esc(session.id) + '">Start session</button>'), false);
}
async function athleteProfile() {
  if (!state.athlete) return athleteTeamPicker();
  const teams = state.athleteTeams.map((entry) => entry.teams?.name).filter(Boolean);
  const month = validMonth(route().params.get("month"));
  const bounds = monthBounds(month);
  const access = athleteToken();
  const [assignments, logs] = await Promise.all([
    getAssignedSessionsInRange(state.athlete.id, bounds.start, bounds.end, access),
    getWorkoutLogsInRange(state.athlete.id, bounds.start, bounds.end, access),
  ]);
  const sessions = calendarSessions(assignments, logs);
  shell('<section class="page-head"><div class="eyebrow">Athlete profile</div><h1>' + esc(athleteFirstName(state.athlete)) + "</h1><p class=\"subtle\">" + esc((state.athleteAgeGroup ? state.athleteAgeGroup + " · " : "") + (teams.join(" · ") || "No team assignment")) + '</p></section>' + scheduledTrainingsCard(month, sessions, "profile") + '<article class="card"><h2>This device</h2><p class="subtle">Your athlete profile is remembered on this device. Profiles are deliberately not private accounts.</p><div class="stack"><button class="button full ghost" data-action="change-athlete">Change athlete</button><button class="button full ghost" data-action="change-age-group">Change age group</button></div></article><p class="right"><a href="#coach/login">Coach mode</a></p>', false);
}

function storedCoachSession() {
  try { return JSON.parse(localStorage.getItem(coachKey) || "null"); } catch { return null; }
}
function saveCoachSession(session) {
  state.coachSession = session;
  localStorage.setItem(coachKey, JSON.stringify(session));
}
async function checkCoach() {
  state.coachSession = storedCoachSession();
  if (!state.coachSession) return false;
  try {
    if (state.coachSession.expires_at && state.coachSession.expires_at * 1000 < Date.now() + 60000) {
      saveCoachSession(await auth.refresh(state.coachSession.refresh_token));
    }
    const response = await getCoachProfile(coachToken());
    if (!response.profile || response.profile.role !== "coach" || !response.profile.active) throw new Error("This account is not an active coach.");
    state.coachProfile = response.profile;
    return true;
  } catch (error) {
    localStorage.removeItem(coachKey);
    state.coachSession = null;
    state.coachProfile = null;
    return false;
  }
}
function coachLogin(message) {
  shell('<section class="login card"><div class="eyebrow">Protected area</div><h1>Coach login</h1><p class="subtle">Use the Supabase account linked to your coach profile.</p>' +
    (message ? '<div class="error-box">' + esc(message) + "</div>" : "") +
    '<form data-form="coach-login" class="stack"><label>Email<input name="email" type="email" autocomplete="email" required></label><label>Password<input name="password" type="password" autocomplete="current-password" required></label><button class="button primary full">Sign in</button></form><p class="subtle">No PIN or admin secret is stored in the browser.</p></section>', true);
}
function dashboardFilterUrl(routeName, params, overrides) {
  const next = new URLSearchParams(params);
  Object.entries(overrides).forEach(([key, value]) => { if (value) next.set(key, value); else next.delete(key); });
  const query = next.toString();
  return routeName + (query ? "?" + query : "");
}
// Shared by both dashboard session lists: the row itself still opens the existing read-only
// review (unchanged), with an explicit Edit button beside it so editing never requires leaving
// the dashboard for the separate Sessions page.
function dashboardSessionRow(sessionId, name, subtitleHtml) {
  return '<div class="list-button"><button type="button" class="session-title-link list-button-trigger" data-action="review-session" data-session="' + esc(sessionId) + '"><span><strong>' + esc(name) + '</strong><br>' + subtitleHtml + '</span><span>›</span></button><button type="button" class="button small ghost" data-action="edit-session-modal" data-session="' + esc(sessionId) + '" aria-label="Edit ' + esc(name) + '">Edit</button></div>';
}
async function coachDashboard() {
  const access = coachToken();
  const params = route().params;
  const month = validMonth(params.get("month")), bounds = monthBounds(month);
  const teamFilter = params.get("team") || "", ageGroupFilter = params.get("ageGroup") || "";
  const results = await Promise.all([
    getActiveAthletes(access),
    db.list("teams", {select:"id,name,age_group,active",active:"eq.true",order:"age_group.asc,name.asc"}, access),
    getTeamCalendar(bounds.start, bounds.end, access, {teamId: teamFilter || undefined, ageGroup: ageGroupFilter || undefined}),
  ]);
  const athletes = results[0], teams = results[1], calendar = results[2];
  const ageGroups = [...new Set(teams.map((team) => team.age_group).filter(Boolean))].sort();
  // UI filters select *which* sessions to show; they never widen what RLS/is_coach() already authorise server-side.
  const todayItems = calendar.filter((item) => item.session.session_date === day());
  const todaySessionIds = todayItems.map((item) => item.session.id);
  const logs = todaySessionIds.length
    ? await db.list("workout_logs", {select:"id,status", session_id:`in.(${todaySessionIds.join(",")})`}, access)
    : [];
  const done = logs.filter((log) => log.status === "completed").length;
  // Denominator is athletes actually assigned today, not just athletes who have started —
  // otherwise a single finished session reads as "1/1" while the rest of the squad hasn't begun.
  const assignments = todaySessionIds.length
    ? await db.list("session_assignments", {select:"athlete_id", session_id:`in.(${todaySessionIds.join(",")})`}, access)
    : [];
  const assigned = assignments.length;
  const filterBar = '<section class="card tight"><div class="grid two">' +
    '<label>Team<select data-dashboard-filter="team"><option value="">All Teams</option>' +
      teams.map((team) => '<option value="' + esc(team.id) + '"' + (teamFilter === team.id ? " selected" : "") + '>' + esc(teamLabel(team)) + "</option>").join("") +
    '</select></label><label>Age group<select data-dashboard-filter="ageGroup"><option value="">All Age Groups</option>' +
      ageGroups.map((group) => '<option value="' + esc(group) + '"' + (ageGroupFilter === group ? " selected" : "") + '>' + esc(group) + "</option>").join("") +
    "</select></label></div>" +
    (teamFilter || ageGroupFilter ? '<button type="button" class="button small ghost" data-action="reset-dashboard-filters">Reset filters</button>' : "") +
    "</section>";
  shell('<section class="page-head"><div class="eyebrow">Coach dashboard</div><h1>Today</h1><p class="subtle">' + dateLabel(day()) + "</p></section>" +
    filterBar +
    '<div class="grid three"><article class="card tight"><div class="metric">' + todayItems.length + '</div><div class="metric-label">Sessions</div></article><article class="card tight"><div class="metric">' + done + "/" + assigned + '</div><div class="metric-label">Complete</div></article><article class="card tight"><div class="metric">' + athletes.length + '</div><div class="metric-label">Athletes</div></article></div>' +
    '<div class="toolbar"><a class="button primary" href="#coach/session/new">+ Create session</a><a class="button" href="#coach/athlete/new">+ Athlete</a><a class="button" href="#coach/exercise/new">+ Exercise</a><a class="button" href="#coach/duplicate-period">⧉ Duplicate training period</a></div>' +
    '<section class="card tight"><div class="split"><div><h2>Athlete entry codes</h2><p class="subtle">Manage training codes for ' + athleteAgeGroups.join(', ') + '.</p></div><a class="button small" href="#coach/access-codes">Manage</a></div></section>' +
    scheduledTrainingsCard(month, calendar, "coach/dashboard", teams) +
    '<section class="card"><h2>Scheduled team sessions</h2>' + (calendar.map((item) => dashboardSessionRow(item.session.id, item.session.name, esc(shortDate(item.session.session_date)) + ' · ' + teamNamesWithDots(item.teams))).join('') || '<p class="subtle">No sessions match the current filters this month.</p>') + '</section>' +
    '<section class="card"><h2>Today’s sessions</h2>' + (todayItems.map((item) => dashboardSessionRow(item.session.id, item.session.name, teamNamesWithDots(item.teams) + ' · <span class="muted">' + (item.session.estimated_duration_minutes || "—") + " min · " + esc(item.session.description || "No description") + '</span>')).join("") || '<p class="subtle">No sessions match the current filters today.</p>') + "</section>", true);
}
function coachAccessCodes() {
  const cards = athleteAgeGroups.map((ageGroup) => '<section class="card"><div class="split"><div><div class="eyebrow">' + ageGroup + '</div><h2>' + ageGroup + ' athlete code</h2></div><span class="pill">Four digits</span></div><form data-form="athlete-access-code" data-age-group="' + ageGroup + '" class="stack"><label>New ' + ageGroup + ' code<input class="pin-input" name="pin" type="tel" inputmode="numeric" autocomplete="new-password" pattern="[0-9]{4}" minlength="4" maxlength="4" required></label><label>Confirm code<input class="pin-input" name="confirm_pin" type="tel" inputmode="numeric" autocomplete="new-password" pattern="[0-9]{4}" minlength="4" maxlength="4" required></label><button class="button primary full">Save ' + ageGroup + ' code</button></form></section>').join("");
  shell('<section class="page-head"><div class="eyebrow">Athlete mode</div><h1>Age group codes</h1><p class="subtle">Each age group has its own code. Codes are not displayed or stored in the browser.</p></section>' + cards, true);
}
const sessionFilters = {"7days":"Previous 7 days onward","upcoming":"Upcoming sessions","30days":"Last 30 days","custom":"Custom date range","all":"All sessions"};
function sessionsFilterBounds(filterValue, params) {
  if (filterValue === "upcoming") return {startDate: day(), endDate: null};
  if (filterValue === "30days") return {startDate: addDays(day(), -30), endDate: day()};
  if (filterValue === "all") return {startDate: null, endDate: null};
  if (filterValue === "custom") return {startDate: params.get("start") || addDays(day(), -7), endDate: params.get("end") || null};
  return {startDate: addDays(day(), -7), endDate: null};
}
function sessionsUrl(params, overrides) {
  const next = new URLSearchParams(params);
  Object.entries(overrides).forEach(([key, value]) => { if (value === null || value === "") next.delete(key); else next.set(key, value); });
  return "coach/sessions?" + next.toString();
}
async function coachSessions() {
  const access = coachToken();
  const params = route().params;
  const filterValue = sessionFilters[params.get("filter")] ? params.get("filter") : "7days";
  const page = Math.max(0, parseInt(params.get("page") || "0", 10) || 0);
  const bounds = sessionsFilterBounds(filterValue, params);
  const {sessions, hasMore} = await getSessionsPage({startDate: bounds.startDate, endDate: bounds.endDate, page, pageSize: 20}, access);
  const filterBar = '<section class="card tight"><div class="grid two">' +
    '<label>Date range<select data-session-filter>' + Object.entries(sessionFilters).map(([value, label]) => '<option value="' + value + '"' + (value === filterValue ? " selected" : "") + ">" + label + "</option>").join("") + "</select></label>" +
    (filterValue === "custom" ? '<label>From<input type="date" data-session-filter-start value="' + esc(bounds.startDate || "") + '"></label><label>To<input type="date" data-session-filter-end value="' + esc(bounds.endDate || "") + '"></label>' : "") +
    "</div></section>";
  shell('<section class="page-head"><div class="split"><div><div class="eyebrow">Programming</div><h1>Sessions</h1></div><a class="button primary" href="#coach/session/new">+ Create</a></div><p class="subtle">Create once, assign, and review completion without modifying athlete logs.</p></section>' + filterBar +
    (sessions.map((session) => '<article class="card"><div class="split"><div><div class="eyebrow">' + shortDate(session.session_date) + '</div><h2>' + esc(session.name) + '</h2><p class="subtle">' + esc(session.description || "No description") + '</p></div><div class="stack"><button class="button small" data-action="review-session" data-session="' + esc(session.id) + '">Review</button><button class="button small ghost" data-action="edit-session" data-session="' + esc(session.id) + '">Edit</button><button class="button small danger" data-action="delete-session" data-session="' + esc(session.id) + '" data-name="' + esc(session.name) + '">Delete</button></div></div></article>').join("") || empty("No sessions in this range.")) +
    '<div class="toolbar"><button class="button small ghost" data-action="sessions-page" data-page="' + (page - 1) + '"' + (page === 0 ? " disabled" : "") + '>← Previous</button><span class="subtle">Page ' + (page + 1) + '</span><button class="button small ghost" data-action="sessions-page" data-page="' + (page + 1) + '"' + (hasMore ? "" : " disabled") + ">Next →</button></div>", true);
}
async function coachDuplicatePeriod() {
  if (!state.duplicate) {
    const teams = await db.list("teams", {select:"id,name,age_group",active:"eq.true",order:"age_group.asc,name.asc"}, coachToken());
    state.duplicate = {sourceStart: day(), sourceEnd: day(), destinationStart: addDays(day(), 7), conflictMode: "add", sourceTeamId: "", destinationTeamId: "", teams, preview: null, excluded: new Set(), result: null, busy: false, error: ""};
  }
  renderDuplicatePeriod();
}
function duplicatePreviewRow(row, excluded) {
  const teams = row.team_names?.length ? esc(row.team_names.join(", ")) : "Individual assignments";
  return '<label class="list-button"><input type="checkbox" data-dup-exclude value="' + esc(row.session_id) + '"' + (excluded ? "" : " checked") + '><span><strong>' + esc(row.session_name) + "</strong><br>" + esc(shortDate(row.session_date)) + " → " + esc(shortDate(row.new_date)) + " · " + teams + " · " + row.exercise_count + " exercise" + (Number(row.exercise_count) === 1 ? "" : "s") + "</span>" + (row.would_conflict ? '<span class="pill">Already duplicated here</span>' : "") + "</label>";
}
function renderDuplicatePeriod() {
  const d = state.duplicate;
  const valid = d.sourceStart && d.sourceEnd && d.destinationStart && d.sourceEnd >= d.sourceStart;
  const destEnd = valid ? addDays(d.destinationStart, dayDiff(d.sourceStart, d.sourceEnd)) : null;
  const sourceTeamOptions = '<option value="">All teams</option>' + d.teams.map((team) => '<option value="' + esc(team.id) + '"' + (d.sourceTeamId === team.id ? " selected" : "") + ">" + esc(teamLabel(team)) + "</option>").join("");
  const teamOptions = '<option value="">Keep original team assignments</option>' + d.teams.map((team) => '<option value="' + esc(team.id) + '"' + (d.destinationTeamId === team.id ? " selected" : "") + ">" + esc(teamLabel(team)) + "</option>").join("");
  const setup = '<section class="card"><div class="grid two">' +
    '<label>Source start<input type="date" data-dup="sourceStart" value="' + esc(d.sourceStart) + '"></label>' +
    '<label>Source end<input type="date" data-dup="sourceEnd" value="' + esc(d.sourceEnd) + '"></label>' +
    '<label>Destination start<input type="date" data-dup="destinationStart" value="' + esc(d.destinationStart) + '"></label>' +
    '<label>Destination end (calculated)<input type="date" value="' + esc(destEnd || "") + '" disabled></label></div>' +
    '<button type="button" class="button small ghost" data-action="dup-select-week">Select full week (Mon–Sun)</button>' +
    '<label>Filter to team<select data-dup="sourceTeamId">' + sourceTeamOptions + '</select></label>' +
    '<div class="grid two"><label>Reassign to team (optional)<select data-dup="destinationTeamId">' + teamOptions + '</select></label>' +
    '<label>If already duplicated here<select data-dup="conflictMode"><option value="add"' + (d.conflictMode === "add" ? " selected" : "") + '>Add a new copy anyway</option><option value="skip"' + (d.conflictMode === "skip" ? " selected" : "") + "\">Skip that session</option></select></label></div>" +
    (d.error ? '<p class="error-box">' + esc(d.error) + "</p>" : "") +
    '<button type="button" class="button primary full" data-action="dup-preview"' + (valid ? "" : " disabled") + ">Preview</button></section>";
  const preview = d.preview ? '<section class="card"><h2>Preview</h2><p class="subtle">' + d.preview.length + " session" + (d.preview.length === 1 ? "" : "s") + " found · uncheck any you want to leave out.</p>" +
    (d.preview.map((row) => duplicatePreviewRow(row, d.excluded.has(row.session_id))).join("") || '<p class="subtle">No sessions were scheduled in the source period.</p>') +
    (d.preview.length ? '<button type="button" class="button primary full" data-action="dup-confirm"' + (d.busy ? " disabled" : "") + ">" + (d.busy ? "Duplicating…" : "Duplicate selected sessions") + "</button>" : "") +
    '<button type="button" class="button full ghost" data-action="dup-cancel">Cancel</button></section>' : "";
  const addedCount = d.result ? d.result.filter((row) => row.status === "added").length : 0;
  const skippedCount = d.result ? d.result.filter((row) => row.status === "skipped").length : 0;
  const result = d.result ? '<section class="card"><h2>Done</h2><p class="subtle">' + addedCount + " session" + (addedCount === 1 ? "" : "s") + " added, " + skippedCount + ' skipped as already duplicated.</p><button type="button" class="button primary full" data-action="dup-reset">Duplicate another period</button></section>' : "";
  shell('<section class="page-head"><div class="eyebrow">Programming</div><h1>Duplicate training period</h1><p class="subtle">Copy a week, custom range, or multiweek block to a new date range. Completed athlete results are never copied, and the source period is never changed.</p></section>' + setup + preview + result, true);
}
async function coachReview(sessionId) {
  const access = coachToken();
  const session = await db.single("programmed_sessions", {select:"*",id:"eq." + sessionId}, access);
  const data = await Promise.all([
    db.list("session_assignments", {select:"athlete_id,profiles!session_assignments_athlete_id_fkey(id,first_name,last_name,name)",session_id:"eq." + sessionId}, access),
    db.list("workout_logs", {select:"id,athlete_id,status,session_rpe,completed_at",session_id:"eq." + sessionId}, access),
    db.list("session_exercises", {select:"*",session_id:"eq." + sessionId,order:"position.asc"}, access),
  ]);
  const assignments = data[0], logs = data[1], exercises = data[2];
  const programmedExercises = exercises.length
    ? exercises.map((exercise) => '<div class="review-exercise"><div class="split"><div><div class="eyebrow">Exercise ' + exercise.position + '</div><h3>' + esc(exercise.exercise_name) + '</h3></div>' + supersetMark(exercise.superset_group) + '</div><div class="prescription">' + plan(exercise) + '</div>' + (exercise.coach_notes ? '<p class="subtle">' + esc(exercise.coach_notes) + '</p>' : "") + '</div>').join("")
    : '<p class="subtle">No exercises have been programmed for this session.</p>';
  shell('<section class="page-head"><div class="split"><div><div class="eyebrow">' + dateLabel(session.session_date) + '</div><h1>' + esc(session.name) + '</h1><p class="subtle">Athlete results are read-only in coach review.</p></div><a class="button small" href="#coach/session/' + esc(sessionId) + '">Edit session</a></div></section><section class="card"><h2>Programmed exercises</h2>' + programmedExercises + '</section><section class="card"><h2>Completion</h2>' +
    assignments.map((assignment) => {
      const profile = Array.isArray(assignment.profiles) ? assignment.profiles[0] : assignment.profiles;
      const log = logs.find((entry) => entry.athlete_id === assignment.athlete_id);
      const status = log?.status || "not_started";
      return '<button class="list-button" ' + (log ? 'data-action="review-log" data-log="' + esc(log.id) + '"' : "disabled") + '><span><strong>' + esc(athleteFullName(profile)) + '</strong><br><span class="' + status.replace("_","-") + '">' + status.replace("_"," ") + '</span></span>' + (log ? statusPill(status) : statusPill("not_started")) + "</button>";
    }).join("") + "</section>", true);
}
async function coachLogDetail(logId) {
  const access = coachToken();
  const workout = await getWorkoutDetail(logId, access);
  const athlete = await db.single("profiles", {select:"id,first_name,last_name,name",id:"eq." + workout.log.athlete_id}, access);
  shell('<section class="page-head"><div class="eyebrow">' + esc(athleteFullName(athlete)) + ' · ' + shortDate(workout.log.session_date) + '</div><h1>' + esc(workout.log.session_name) + '</h1><p class="subtle">' + statusPill(workout.log.status) + (workout.log.session_rpe != null ? " Session RPE " + workout.log.session_rpe : "") + "</p></section>" +
    workout.exercises.map((exercise) => '<article class="card session-log"><div class="split"><h2>' + esc(exercise.exercise_name) + '</h2>' + supersetMark(exercise.superset_group) + '</div><div class="prescription">' + plan(exercise) + "</div>" +
      Array.from({length:exercise.sets}, (_, index) => { const set = exercise.setLogs.find((row) => row.set_number === index + 1); return '<div class="previous-line"><span>Set ' + (index + 1) + "</span><strong>" + (set ? formattedSet(set, exercise.tracking_type) : "—") + "</strong></div>"; }).join("") + "</article>").join("") +
    (workout.log.athlete_notes ? '<article class="card"><h3>Athlete notes</h3><p>' + esc(workout.log.athlete_notes) + "</p></article>" : ""), true);
}
function blankEntry(exercise) {
  return { exercise_id:exercise?.id || "", exercise_name:exercise?.name || "", tracking_type:exercise?.tracking_type || "weight_reps", sets:3, superset_group:"", prescribed_reps:"", prescribed_load_kg:"", prescribed_percent:"", target_rpe:"", target_rir:"", tempo:"", rest_seconds:"", coach_notes:"", instructions:exercise?.default_instructions || "", video_url:exercise?.video_url || "", custom_unit:"" };
}
async function setupBuilder(kind, id, templateId) {
  const access = coachToken();
  const base = await Promise.all([
    db.list("exercises", {select:"*",active:"eq.true",order:"name.asc"}, access),
    getActiveAthletes(access),
    db.list("teams", {select:"*",active:"eq.true",order:"name.asc"}, access),
    db.list("athlete_teams", {select:"athlete_id,team_id"}, access),
  ]);
  const b = { kind, id:id || null, sourceTemplateId:templateId || null, exercises:base[0], athletes:base[1], teams:base[2], memberships:base[3], entries:[], assignmentIds:[], teamId:"", all:false, date:day(), name:"", description:"", sessionType:null, sessionTypeManual:false, duration:"" };
  if (id) {
    const loaded = await Promise.all([
      db.single(kind === "session" ? "programmed_sessions" : "session_templates", {select:"*",id:"eq." + id}, access),
      db.list(kind === "session" ? "session_exercises" : "template_exercises", {select:"*",[kind === "session" ? "session_id" : "template_id"]:"eq." + id,order:"position.asc"}, access),
    ]);
    const record = loaded[0];
    b.entries = loaded[1];
    b.name = record.name; b.description = record.description || "";
    b.sessionType = sessionType(record); b.sessionTypeManual = Boolean(record.session_type);
    if (kind === "session") {
      b.date = record.session_date; b.duration = record.estimated_duration_minutes || "";
      const assignments = await db.list("session_assignments", {select:"athlete_id,assigned_team_id",session_id:"eq." + id}, access);
      b.assignmentIds = assignments.map((item) => item.athlete_id);
      b.teamId = assignments.find((item) => item.assigned_team_id)?.assigned_team_id || "";
    }
  } else if (templateId && kind === "session") {
    const template = await db.single("session_templates", {select:"*",id:"eq." + templateId}, access);
    const entries = await db.list("template_exercises", {select:"*",template_id:"eq." + templateId,order:"position.asc"}, access);
    b.name = template.name; b.description = template.description || "";
    b.sessionType = sessionType(template); b.sessionTypeManual = Boolean(template.session_type); b.entries = entries;
  }
  if (!b.entries.length && b.exercises.length) b.entries = [blankEntry(b.exercises[0])];
  state.builder = b;
}
// Lets a coach edit a session directly from the dashboard without leaving it: builds the same
// state the full-page editor uses, then renders it in a modal instead of navigating away.
async function editSessionModal(sessionId) {
  await setupBuilder("session", sessionId);
  state.builder.modal = true;
  builder();
}
let comboSeq = 0;
function comboOptions(combo) {
  try { return JSON.parse(combo.dataset.comboOptions || "[]"); } catch { return []; }
}
// Search text also covers category/meta so e.g. "squat" or "core" both narrow the list.
function comboSearchText(option) { return (option.label + " " + (option.meta || "")).toLowerCase(); }
function filterCombo(input) {
  const combo = input.closest("[data-combo]"), options = comboOptions(combo);
  const search = input.value.trim().toLowerCase();
  const matches = search ? options.filter((option) => comboSearchText(option).includes(search)) : options;
  const list = combo.querySelector("[data-combo-list]");
  const shown = matches.slice(0, 50);
  list.innerHTML = shown.map((option, index) => '<button type="button" class="combo-option" role="option" id="' + combo.dataset.comboId + "-opt-" + index + '" data-action="pick-combo" data-id="' + esc(option.id) + '" data-label="' + esc(option.label) + '">' + esc(option.label) + (option.meta ? ' <span class="combo-option-meta">' + esc(option.meta) + '</span>' : '') + "</button>").join("") || '<p class="combo-empty" role="status">No matches</p>';
  list.hidden = false;
  combo.dataset.activeIndex = "-1";
  input.setAttribute("aria-expanded", "true");
  input.removeAttribute("aria-activedescendant");
  const valueInput = combo.querySelector("[data-combo-value]");
  if (!options.some((option) => option.label === input.value)) valueInput.value = "";
}
function moveComboHighlight(combo, delta) {
  const options = [...combo.querySelectorAll(".combo-option")];
  if (!options.length) return;
  let index = Number(combo.dataset.activeIndex || "-1") + delta;
  if (index < 0) index = options.length - 1;
  if (index >= options.length) index = 0;
  combo.dataset.activeIndex = String(index);
  options.forEach((option, i) => option.classList.toggle("is-active", i === index));
  options[index].scrollIntoView({block: "nearest"});
  combo.querySelector("[data-combo-search]").setAttribute("aria-activedescendant", options[index].id);
}
function selectComboOption(combo, option) {
  combo.querySelector("[data-combo-value]").value = option.dataset.id;
  const input = combo.querySelector("[data-combo-search]");
  input.value = option.dataset.label;
  input.setAttribute("aria-expanded", "false");
  input.removeAttribute("aria-activedescendant");
  combo.querySelector("[data-combo-list]").hidden = true;
}
function comboField(name, options, selectedId, placeholder) {
  const current = options.find((option) => option.id === selectedId)?.label || "";
  const comboId = "combo-" + comboSeq++;
  return '<div class="combo" data-combo data-combo-id="' + comboId + '" data-combo-options="' + esc(JSON.stringify(options)) + '">' +
    '<input type="text" class="combo-input" data-combo-search autocomplete="off" role="combobox" aria-expanded="false" aria-autocomplete="list" aria-haspopup="listbox" aria-controls="' + comboId + '-list" placeholder="' + esc(placeholder) + '" value="' + esc(current) + '">' +
    '<input type="hidden" name="' + esc(name) + '" data-combo-value value="' + esc(selectedId || "") + '">' +
    '<div class="combo-list" id="' + comboId + '-list" data-combo-list role="listbox" hidden></div></div>';
}
function builderInputs(entry, index, library) {
  const options = library.map((exercise) => ({id: exercise.id, label: exercise.name, meta: exercise.category}));
  return '<article class="card coach-builder-item"><div class="split"><h3>Exercise ' + (index + 1) + '</h3><div class="reorder"><button type="button" class="button small ghost" data-action="move-entry" data-index="' + index + '" data-direction="-1">↑</button><button type="button" class="button small ghost" data-action="move-entry" data-index="' + index + '" data-direction="1">↓</button><button type="button" class="button small danger" data-action="remove-entry" data-index="' + index + '">×</button></div></div>' +
    '<div class="grid two"><label>Exercise' + comboField("exercise_id_" + index, options, entry.exercise_id, "Search exercise") + '</label><label>Sets<input name="sets_' + index + '" type="number" min="1" max="30" value="' + esc(entry.sets || 3) + '"></label><label>Superset<select name="superset_' + index + '">' + supersetOptions(entry.superset_group) + '</select></label><label>Reps<input name="reps_' + index + '" type="number" min="0" step=".5" value="' + esc(entry.prescribed_reps || "") + '"></label><label>Load (kg)<input name="load_' + index + '" type="number" min="0" step=".5" value="' + esc(entry.prescribed_load_kg || "") + '"></label><label>Percentage<input name="percent_' + index + '" type="number" min="0" max="100" step=".5" value="' + esc(entry.prescribed_percent || "") + '"></label><label>Target RPE<input name="rpe_' + index + '" type="number" min="0" max="10" step=".5" value="' + esc(entry.target_rpe || "") + '"></label><label>Rest (seconds)<input name="rest_' + index + '" type="number" min="0" value="' + esc(entry.rest_seconds || "") + '"></label><label>Tempo<input name="tempo_' + index + '" value="' + esc(entry.tempo || "") + '"></label></div><label>Coach notes<textarea name="notes_' + index + '">' + esc(entry.coach_notes || "") + '</textarea></label><details><summary>More prescription options</summary><div class="grid two"><label>Target RIR<input name="rir_' + index + '" type="number" min="0" max="10" step=".5" value="' + esc(entry.target_rir || "") + '"></label><label>Custom unit<input name="unit_' + index + '" value="' + esc(entry.custom_unit || "") + '"></label><label>Video URL<input name="video_' + index + '" type="url" value="' + esc(entry.video_url || "") + '"></label></div><label>Exercise instructions<textarea name="instructions_' + index + '">' + esc(entry.instructions || "") + "</textarea></label></details></article>";
}
function builder() {
  const b = state.builder;
  const isSession = b.kind === "session";
  const selectedSessionType = sessionTypes.includes(b.sessionType) ? b.sessionType : inferredSessionType(b);
  const people = b.athletes.map((athlete) => '<option value="' + esc(athlete.id) + '"' + (b.assignmentIds.includes(athlete.id) ? " selected" : "") + ">" + esc(athleteFullName(athlete)) + "</option>").join("");
  const teams = '<option value="">No team</option>' + b.teams.map((team) => '<option value="' + esc(team.id) + '"' + (b.teamId === team.id ? " selected" : "") + ">" + esc(teamLabel(team)) + "</option>").join("");
  const headerTitle = (b.id ? "Edit " : "Create ") + (isSession ? "session" : "template");
  const body = '<form data-form="builder" class="stack">' +
    '<section class="card"><div class="grid two">' + (isSession ? '<label>Date<input name="date" type="date" value="' + esc(b.date) + '"></label>' : "") + '<label>Name<input data-builder-name name="name" required value="' + esc(b.name) + '"></label><label>Session type<select name="session_type" data-session-type data-manual="' + (b.sessionTypeManual ? "true" : "false") + '">' + sessionTypeOptions(selectedSessionType) + '</select></label>' + (isSession ? '<label>Estimated minutes<input name="duration" type="number" min="1" value="' + esc(b.duration) + '"></label>' : "") + '</div><label>Description<textarea data-builder-description name="description">' + esc(b.description) + '</textarea></label><p class="subtle builder-colour-hint">This saved type controls the athlete calendar colour. The suggested type updates from the name until you choose one.</p></section>' +
    '<section><div class="split"><h2>Exercises</h2><button type="button" class="button small" data-action="new-exercise">+ New exercise</button></div>' + b.entries.map((entry,index) => builderInputs(entry,index,b.exercises)).join("") + '<button type="button" class="button full ghost" data-action="add-entry">+ Add exercise</button></section>' +
    (isSession ? '<section class="card"><div class="split"><h2>Assign athletes</h2><button type="button" class="button small ghost" data-action="new-team">+ Team</button></div><div class="grid two"><label>Team<select name="team">' + teams + '</select></label><label>Individual athletes<select multiple name="athletes" size="5">' + people + '</select></label></div><label class="inline"><input type="checkbox" name="everyone"' + (b.all ? " checked" : "") + '> Everyone active</label><p class="subtle">A selected team expands to all of its active members. You can also add individual athletes.</p></section>' : "") +
    '<button class="button primary full">Save ' + (isSession ? "session" : "template") + "</button>" + (b.modal ? '<button type="button" class="button full ghost" data-action="close-modal">Cancel</button>' : "") + "</form>";
  if (b.modal) return modal('<div class="split"><div><div class="eyebrow">Dashboard</div><h2>' + headerTitle + '</h2></div><button type="button" class="button small ghost" data-action="close-modal" aria-label="Close without saving">×</button></div>' + body);
  shell('<section class="page-head"><div class="eyebrow">' + (b.id ? "Edit" : "Create") + " " + b.kind + '</div><h1>' + (isSession ? "Program session" : "Save template") + '</h1><p class="subtle">Fields stay optional so programming remains fast.</p></section>' + body, true);
}
async function coachTemplates() {
  const templates = await db.list("session_templates", {select:"*",order:"updated_at.desc"}, coachToken());
  shell('<section class="page-head"><div class="split"><div><div class="eyebrow">Reusable programming</div><h1>Templates</h1></div><a class="button primary" href="#coach/template/new">+ Template</a></div><p class="subtle">Build a workout once, then schedule a copy whenever you need it.</p>' +
    (templates.length ? '<input data-quick-search="[data-template-card]" type="search" placeholder="Search templates" aria-label="Search templates">' : "") + '</section>' +
    (templates.map((template) => '<article class="card" data-template-card data-search="' + esc(template.name.toLowerCase()) + '"><div class="split"><div><h2>' + esc(template.name) + '</h2><p class="subtle">' + esc(template.description || "No description") + '</p></div><div class="stack"><a class="button small primary" href="#coach/session/new?template=' + esc(template.id) + '">Use template</a><button class="button small ghost" data-action="edit-template" data-template="' + esc(template.id) + '">Edit</button></div></div></article>').join("") || empty("No templates yet. Save one of your common sessions.")) +
    (templates.length ? '<p class="subtle hidden" data-quick-search-empty>No templates match your search.</p>' : ""), true);
}
async function coachAthletes() {
  const access = coachToken();
  const results = await Promise.all([
    getActiveAthletes(access),
    db.list("teams", {select:"id,name,age_group,active",active:"eq.true",order:"age_group.asc,name.asc"}, access),
  ]);
  const athletes = results[0], teams = results[1];
  shell('<section class="page-head"><div class="split"><div><div class="eyebrow">Squad</div><h1>Athletes</h1></div><div class="toolbar"><button class="button" data-action="new-team">+ Team</button><a class="button primary" href="#coach/athlete/new">+ Athlete</a></div></div><p class="subtle">' + results[0].length + " active athlete" + (results[0].length === 1 ? "" : "s") + " shown in the athlete selector.</p></section>" +
    athletes.map((athlete) => '<button class="list-button" data-action="edit-athlete" data-athlete="' + esc(athlete.id) + '"><span><strong>' + esc(athleteFullName(athlete)) + '</strong><br><span class="muted">' + (athlete.active ? "Active" : "Inactive") + '</span></span><span>›</span></button>').join("") +
    '<section class="card"><div class="split"><div><h2>Teams</h2><p class="subtle">Manage active and removed squads.</p></div><button class="button small ghost" data-action="new-team">+ Team</button></div>' +
    (teams.map((team) => '<button class="list-button" data-action="edit-team" data-team="' + esc(team.id) + '"><span><strong>' + esc(teamLabel(team)) + '</strong><br><span class="muted">' + (team.active ? "Active" : "Removed") + '</span></span><span>›</span></button>').join("") || '<p class="subtle">No teams yet.</p>') + '</section>', true);
}
async function athleteEditor(id) {
  const access = coachToken();
  const values = await Promise.all([
    id ? db.single("profiles", {select:"*",id:"eq." + id}, access) : Promise.resolve({first_name:"",last_name:"",name:"",active:true}),
    db.list("teams", {select:"*",active:"eq.true",order:"age_group.asc,name.asc"}, access),
    id ? db.list("athlete_teams", {select:"team_id",athlete_id:"eq." + id}, access) : Promise.resolve([]),
  ]);
  const athlete = values[0], teams = values[1], assigned = values[2].map((entry) => entry.team_id);
  const fullName = athleteFullName(athlete);
  shell('<section class="page-head"><div class="eyebrow">' + (id ? "Edit athlete" : "New athlete") + '</div><h1>' + (id ? esc(fullName) : "Add athlete") + '</h1></section><form data-form="athlete" data-athlete="' + esc(id || "") + '" class="stack"><section class="card"><div class="grid two"><label>First name<input name="first_name" required value="' + esc(athlete.first_name || "") + '"></label><label>Last name<input name="last_name" required value="' + esc(athlete.last_name || "") + '"></label></div><p class="notice rollover-note"><strong>Season rollover</strong><br>Moving this athlete to a new season’s team or age group? Edit their team here rather than creating a new profile. Their training history stays attached to this profile.</p><label class="inline"><input type="checkbox" name="active"' + (athlete.active ? " checked" : "") + '> Active in athlete selector</label><label>Teams<select multiple name="teams" size="5">' + teams.map((team) => '<option value="' + esc(team.id) + '"' + (assigned.includes(team.id) ? " selected" : "") + ">" + esc(teamLabel(team)) + "</option>").join("") + '</select></label></section><button class="button primary full">Save athlete</button>' + (id && athlete.active ? '<button type="button" class="button full ghost" data-action="archive-athlete" data-athlete="' + esc(id) + '" data-name="' + esc(fullName) + '">Archive athlete</button><button type="button" class="button danger full" data-action="delete-athlete" data-athlete="' + esc(id) + '" data-name="' + esc(fullName) + '">Delete permanently</button>' : "") + '</form>' + (id ? '<p class="right"><button class="button ghost" data-action="coach-athlete-history" data-athlete="' + esc(id) + '">View workout history</button></p>' : ""), true);
}
async function teamEditor(id) {
  const team = await db.single("teams", {select:"id,name,age_group,active",id:"eq." + id}, coachToken());
  shell('<section class="page-head"><div class="eyebrow">Team</div><h1>' + esc(teamLabel(team)) + '</h1><p class="subtle">Archive hides a team while preserving history. Permanent deletion is only available when it has no players or current/future assignments.</p></section><form data-form="team" data-team="' + esc(team.id) + '" class="stack"><section class="card"><div class="grid two"><label>Name<input name="name" required value="' + esc(team.name) + '"></label><label>Age group<select name="age_group" required>' + ageGroupOptions(team.age_group, true) + '</select></label></div><label class="inline"><input type="checkbox" name="active"' + (team.active ? " checked" : "") + '> Active for athlete selection and programming</label></section><button class="button primary full">Save team</button>' + (team.active ? '<button type="button" class="button full ghost" data-action="archive-team" data-team="' + esc(team.id) + '" data-name="' + esc(teamLabel(team)) + '">Archive team</button><button type="button" class="button danger full" data-action="delete-team" data-team="' + esc(team.id) + '" data-name="' + esc(teamLabel(team)) + '">Delete permanently</button>' : "") + '</form>', true);
}
async function coachExercises() {
  const exercises = await db.list("exercises", {select:"*",order:"name.asc"}, coachToken());
  shell('<section class="page-head"><div class="split"><div><div class="eyebrow">Exercise library</div><h1>Exercises</h1></div><a class="button primary" href="#coach/exercise/new">+ Exercise</a></div><p class="subtle">Searchable building blocks with a tracking type that adapts athlete logging.</p><input data-quick-search="[data-exercise-card]" type="search" placeholder="Search exercise library" aria-label="Search exercise library"></section>' +
    exercises.map((exercise) => '<button class="list-button" data-exercise-card data-search="' + esc((exercise.name + " " + exercise.category).toLowerCase()) + '" data-action="edit-exercise" data-exercise="' + esc(exercise.id) + '"><span><strong>' + esc(exercise.name) + '</strong><br><span class="muted">' + esc(exercise.category) + " · " + esc(exercise.tracking_type.replace("_"," + ")) + '</span></span><span class="pill">' + (exercise.active ? "Active" : "Inactive") + "</span></button>").join("") +
    '<p class="subtle hidden" data-quick-search-empty>No exercises match your search.</p>', true);
}
function trackingOptions(selected) {
  return ["weight_reps","reps_only","duration","distance","height","power","conditioning","custom"].map((type) => '<option value="' + type + '"' + (type === selected ? " selected" : "") + ">" + type.replace("_"," + ") + "</option>").join("");
}
async function exerciseEditor(id) {
  const exercise = id ? await db.single("exercises", {select:"*",id:"eq." + id}, coachToken()) : {name:"",category:"Other",tracking_type:"weight_reps",default_instructions:"",video_url:"",active:true};
  const categories = ["Squat","Hinge","Push","Pull","Single Leg","Core","Plyometric","Speed","Conditioning","Mobility","Prehab","Other"];
  shell('<section class="page-head"><div class="eyebrow">' + (id ? "Edit exercise" : "New exercise") + '</div><h1>' + (id ? esc(exercise.name) : "Add exercise") + '</h1></section><form data-form="exercise" data-exercise="' + esc(id || "") + '" class="stack"><section class="card"><div class="grid two"><label>Name<input name="name" required value="' + esc(exercise.name) + '"></label><label>Category<select name="category">' + categories.map((category) => '<option' + (category === exercise.category ? " selected" : "") + ">" + category + "</option>").join("") + '</select></label><label>Tracking type<select name="tracking_type">' + trackingOptions(exercise.tracking_type) + '</select></label><label>Video URL<input name="video_url" type="url" value="' + esc(exercise.video_url || "") + '"></label></div><label>Default instructions<textarea name="instructions">' + esc(exercise.default_instructions || "") + '</textarea></label><label class="inline"><input type="checkbox" name="active"' + (exercise.active ? " checked" : "") + '> Active in library</label></section><button class="button primary full">Save exercise</button></form>', true);
}
function modal(content) {
  document.querySelector(".modal-backdrop")?.remove();
  const wrap = document.createElement("div");
  wrap.className = "modal-backdrop";
  wrap.innerHTML = '<section class="modal" role="dialog" aria-modal="true" tabindex="-1">' + content + "</section>";
  document.body.append(wrap);
  // Closing mid-save would orphan the in-flight request and could flash a stale dashboard; block it like disabled buttons already do.
  wrap.addEventListener("click", (event) => { if (event.target === wrap && !wrap.querySelector('[data-busy="true"]')) closeModal(); });
  const section = wrap.querySelector(".modal");
  (section.querySelector("[autofocus]") || section).focus({preventScroll: true});
}
function closeModal() {
  // Only discard the in-progress edit when the builder itself is the modal being closed —
  // not when a nested quick-create (exercise/team) modal closes to return to the builder.
  const backdrop = document.querySelector(".modal-backdrop");
  if (state.builder?.modal && backdrop?.querySelector('[data-form="builder"]')) state.builder = null;
  backdrop?.remove();
}
function newExerciseModal() {
  modal('<div class="split"><h2>Create exercise</h2><button class="button small ghost" data-action="close-modal">×</button></div><form data-form="quick-exercise" class="stack"><label>Name<input name="name" required autofocus></label><div class="grid two"><label>Category<select name="category"><option>Other</option><option>Squat</option><option>Hinge</option><option>Push</option><option>Pull</option><option>Single Leg</option><option>Core</option><option>Plyometric</option><option>Speed</option><option>Conditioning</option></select></label><label>Tracking<select name="tracking_type">' + trackingOptions("weight_reps") + '</select></label></div><button class="button primary full">Create and add</button></form>');
}
function newTeamModal() {
  modal('<div class="split"><h2>Create team</h2><button class="button small ghost" data-action="close-modal">×</button></div><form data-form="quick-team" class="stack"><label>Team name<input name="name" required autofocus></label><label>Age group<select name="age_group" required>' + ageGroupOptions("", true) + '</select></label><button class="button primary full">Create team</button></form>');
}
async function deleteSessionModal(sessionId, name) {
  const logs = await db.list("workout_logs", {select:"id",session_id:"eq." + sessionId,limit:"1"}, coachToken());
  if (logs.length) {
    return modal('<div class="split"><h2>Session cannot be deleted</h2><button class="button small ghost" data-action="close-modal">×</button></div><p class="subtle">At least one athlete has started this session. Their completed or in-progress workout is historical data and cannot be deleted.</p><button class="button full ghost" data-action="close-modal">Close</button>');
  }
  modal('<div class="split"><h2>Delete session permanently?</h2><button class="button small ghost" data-action="close-modal">×</button></div><p class="subtle"><strong>' + esc(name) + '</strong> and its assignments will be permanently deleted. No athlete has started it. This cannot be undone.</p><form data-form="delete-session" data-session="' + esc(sessionId) + '" class="stack"><button class="button danger full">Delete permanently</button><button type="button" class="button full ghost" data-action="close-modal">Keep session</button></form>');
}
function archiveAthleteModal(athleteId, name) {
  modal('<div class="split"><h2>Archive athlete?</h2><button class="button small ghost" data-action="close-modal">×</button></div><p class="subtle"><strong>' + esc(name) + '</strong> will no longer appear in athlete selection. Their workout history is retained.</p><form data-form="archive-athlete" data-athlete="' + esc(athleteId) + '" class="stack"><button class="button danger full">Archive athlete</button><button type="button" class="button full ghost" data-action="close-modal">Keep athlete</button></form>');
}
async function deleteAthleteModal(athleteId, name) {
  const logs = await db.list("workout_logs", {select:"id",athlete_id:"eq." + athleteId,limit:"1"}, coachToken());
  if (logs.length) return modal('<div class="split"><h2>Athlete cannot be deleted</h2><button class="button small ghost" data-action="close-modal">×</button></div><p class="subtle"><strong>' + esc(name) + '</strong> has workout history. Archive the athlete instead so their records remain accurate.</p><button class="button full ghost" data-action="close-modal">Close</button>');
  modal('<div class="split"><h2>Delete athlete permanently?</h2><button class="button small ghost" data-action="close-modal">×</button></div><p class="subtle"><strong>' + esc(name) + '</strong>, their team memberships, and unstarted session assignments will be permanently deleted. This cannot be undone.</p><form data-form="delete-athlete" data-athlete="' + esc(athleteId) + '" class="stack"><button class="button danger full">Delete permanently</button><button type="button" class="button full ghost" data-action="close-modal">Keep athlete</button></form>');
}
function archiveTeamModal(teamId, name) {
  modal('<div class="split"><h2>Archive team?</h2><button class="button small ghost" data-action="close-modal">×</button></div><p class="subtle"><strong>' + esc(name) + '</strong> will no longer appear for athlete selection or new programming. Existing assignments and history stay intact.</p><form data-form="archive-team" data-team="' + esc(teamId) + '" class="stack"><button class="button danger full">Archive team</button><button type="button" class="button full ghost" data-action="close-modal">Keep team</button></form>');
}
async function teamHasFutureAssignment(teamId, access) {
  const assignments = await db.list("session_assignments", {select:"id,programmed_sessions!session_assignments_session_id_fkey(session_date)",assigned_team_id:"eq." + teamId}, access);
  return assignments.some((assignment) => {
    const session = Array.isArray(assignment.programmed_sessions) ? assignment.programmed_sessions[0] : assignment.programmed_sessions;
    return session?.session_date >= day();
  });
}
async function deleteTeamModal(teamId, name) {
  const [memberships, hasFutureAssignment] = await Promise.all([
    db.list("athlete_teams", {select:"athlete_id",team_id:"eq." + teamId,limit:"1"}, coachToken()),
    teamHasFutureAssignment(teamId, coachToken()),
  ]);
  if (memberships.length || hasFutureAssignment) {
    const reason = memberships.length ? "it still has athlete memberships" : "it has a current or future session assignment";
    return modal('<div class="split"><h2>Team cannot be deleted</h2><button class="button small ghost" data-action="close-modal">×</button></div><p class="subtle"><strong>' + esc(name) + '</strong> cannot be permanently deleted because ' + reason + '. Remove those links first, or archive the team instead.</p><button class="button full ghost" data-action="close-modal">Close</button>');
  }
  modal('<div class="split"><h2>Delete team permanently?</h2><button class="button small ghost" data-action="close-modal">×</button></div><p class="subtle"><strong>' + esc(name) + '</strong> has no athlete memberships or current/future assignments. It will be permanently deleted. This cannot be undone.</p><form data-form="delete-team" data-team="' + esc(teamId) + '" class="stack"><button class="button danger full">Delete permanently</button><button type="button" class="button full ghost" data-action="close-modal">Keep team</button></form>');
}
function finishModal(logId) {
  const saved = state.saver.log;
  let feedback = {};
  try { feedback = JSON.parse(localStorage.getItem('cbi-feedback-' + logId) || '{}'); } catch {}
  const editing = saved.status === 'completed';
  modal('<div class="eyebrow">' + (editing ? 'Update results' : 'Almost done') + '</div><h2>' + (editing ? 'Save changes?' : 'Finish session?') + '</h2><p class="subtle">Only entered sets are saved. You can leave feedback blank and edit your results later.</p><form data-form="finish" data-log="' + esc(logId) + '" class="stack"><label>Session RPE (optional)<input name="rpe" type="number" min="0" max="10" step=".5" inputmode="decimal" value="' + esc(feedback.rpe ?? saved.session_rpe ?? '') + '"></label><label>Session notes (optional)<textarea name="notes" maxlength="10000">' + esc(feedback.notes ?? saved.athlete_notes ?? '') + '</textarea></label><p data-submit-status role="status"></p><button class="button primary full">' + (editing ? 'Save updated results' : 'Complete session') + '</button><button type="button" class="button full ghost" data-action="close-modal">Keep training</button></form>');
}
async function saveBuilder(form) {
  const b = state.builder, values = new FormData(form), access = coachToken(), isSession = b.kind === "session";
  // Every row must resolve to a real exercise_id — silently dropping an unmatched row would
  // quietly discard whatever the coach programmed into it, so this blocks the save instead.
  const entries = b.entries.map((entry,index) => {
    const exercise = b.exercises.find((item) => item.id === values.get("exercise_id_" + index));
    if (!exercise) throw new Error("Choose an exercise for row " + (index + 1) + ", or remove that row.");
    return { exercise_id:exercise.id, exercise_name:exercise.name, tracking_type:exercise.tracking_type, position:index + 1, superset_group:values.get("superset_" + index) || null,
      sets:Number(values.get("sets_" + index) || 3), prescribed_reps:numeric(values.get("reps_" + index)), prescribed_load_kg:numeric(values.get("load_" + index)),
      prescribed_percent:numeric(values.get("percent_" + index)), target_rpe:numeric(values.get("rpe_" + index)), target_rir:numeric(values.get("rir_" + index)), rest_seconds:numeric(values.get("rest_" + index)),
      tempo:values.get("tempo_" + index) || null, coach_notes:values.get("notes_" + index) || null, instructions:values.get("instructions_" + index) || exercise.default_instructions || null, video_url:values.get("video_" + index) || exercise.video_url || null, custom_unit:values.get("unit_" + index) || null };
  });
  if (!entries.length) throw new Error("Add at least one exercise.");
  const selected = isSession ? new Set(values.getAll("athletes")) : null;
  const selectedTeam = isSession ? values.get("team") : null;
  if (isSession) {
    if (values.get("everyone")) b.athletes.forEach((athlete) => selected.add(athlete.id));
    if (selectedTeam) b.memberships.filter((membership) => membership.team_id === selectedTeam).forEach((membership) => selected.add(membership.athlete_id));
    if (!selected.size) throw new Error("Assign at least one athlete, team, or everyone.");
  }
  let recordId = b.id;
  const requestedType = values.get("session_type");
  const body = {name:values.get("name"),description:values.get("description") || null,session_type:sessionTypes.includes(requestedType) ? requestedType : inferredSessionType({name:values.get("name"),description:values.get("description")}),created_by:state.coachProfile.id};
  if (isSession) { body.session_date = values.get("date"); body.estimated_duration_minutes = numeric(values.get("duration")); }
  const table = isSession ? "programmed_sessions" : "session_templates";
  if (recordId) {
    await db.update(table, {id:"eq." + recordId}, body, access);
    await db.remove(isSession ? "session_exercises" : "template_exercises", {[isSession ? "session_id" : "template_id"]:"eq." + recordId}, access);
    if (isSession) await db.remove("session_assignments", {session_id:"eq." + recordId}, access);
  } else {
    const created = await db.insert(table, body, access);
    recordId = created[0].id;
  }
  const childKey = isSession ? "session_id" : "template_id";
  await db.insert(isSession ? "session_exercises" : "template_exercises", entries.map((entry) => ({...entry,[childKey]:recordId})), access);
  if (isSession) {
    await db.insert("session_assignments", [...selected].map((athleteId) => ({session_id:recordId,athlete_id:athleteId,assigned_team_id:selectedTeam || null})), access);
  }
  toast(isSession ? "Session saved" : "Template saved");
  // Opened from the dashboard: stay put and refresh it in place so the current
  // team/age-group/month filters survive, instead of navigating to the full review page.
  if (b.modal) { closeModal(); return coachDashboard(); }
  go(isSession ? "coach/review/" + recordId : "coach/templates");
}

function readSetRow(row) {
  const result = {workout_exercise_id:row.dataset.exercise,set_number:Number(row.dataset.number)};
  row.querySelectorAll("[data-set-input]").forEach((input) => { result[input.dataset.field] = numeric(input.value); });
  return result;
}
function saveStatus(message, mode) {
  const target = document.querySelector("#save-status");
  if (target) { target.textContent = message; target.className = "status " + (mode || ""); }
  const error = document.querySelector('#save-error');
  if (error) {
    error.classList.toggle('hidden', mode !== 'error');
    if (mode === 'error') error.innerHTML = esc(message) + ' <button class="button small" data-action="retry-workout">Retry</button> <button class="button small" data-action="review-saved">Review saved results</button>';
  }
}
function currentLogId() {
  return document.querySelector("[data-set-row]")?.dataset.log || null;
}
function outstandingDrafts(logId) {
  const id = logId || currentLogId();
  if (!id) return [];
  return Object.values(draftStore(id)).map((record) => ({ logId: id, record }));
}
function startRetryLoop() {
  if (state.retryTimer) return;
  state.retryTimer = setInterval(() => { pushDrafts().catch(() => {}); }, RETRY_MS);
}
function stopRetryLoop() {
  if (state.retryTimer) { clearInterval(state.retryTimer); state.retryTimer = null; }
}
// Re-sends every unsynced set for a log. Returns true only when nothing is left.
async function pushDrafts(logId) {
  const saver = state.saver;
  if (!saver || saver.log.id !== currentLogId() || state.submitting || saver.log.status === 'completed') return false;
  try {
    await saver.flush();
    if (!outstandingDrafts(saver.log.id).length) stopRetryLoop();
    else startRetryLoop();
    return true;
  } catch (error) {
    if (saver.conflict) stopRetryLoop(); else startRetryLoop();
    return false;
  }
}
function scheduleSave(row, instant) {
  if (state.submitting || !state.saver || row.dataset.log !== state.saver.log.id || row.querySelector('input:disabled')) return true;
  if ([...row.querySelectorAll('input')].some(input => !input.validity.valid)) {
    saveStatus('Check the highlighted set values before saving.', 'error');
    return false;
  }
  const record = readSetRow(row);
  if (JSON.stringify(record) === row.dataset.lastValue) return true;
  try {
    state.saver.put(record);
    row.dataset.lastValue = JSON.stringify(record);
  } catch {
    saveStatus('Device storage is unavailable. Keep this page open and enable storage before saving.', 'error');
    return false;
  }
  clearTimeout(state.saveTimer);
  if (state.saver.log.status === 'completed') { saveStatus('Changes on this device — choose Save changes', 'saving'); return true; }
  saveStatus('Saving…', 'saving');
  // Blur coalesces neighbouring inputs instead of starting another per-set write.
  state.saveTimer = setTimeout(() => pushDrafts(), instant ? 100 : SAVE_DEBOUNCE_MS);
  return true;
}
function captureSets() {
  for (const input of document.querySelectorAll('[data-set-input]:not(:disabled)')) {
    if (!input.reportValidity()) throw new Error('Check the set values before saving.');
  }
  for (const row of document.querySelectorAll('[data-set-row]')) {
    if (!scheduleSave(row, false)) throw new Error('Changes could not be saved on this device. Keep this page open and enable storage.');
  }
  clearTimeout(state.saveTimer);
}
async function reviewSavedResults() {
  const saver = state.saver;
  await saver.queue;
  const workout = await getWorkoutDetail(saver.log.id, athleteToken());
  if (workout.log.athlete_id !== state.athlete?.id) throw new Error('Select the correct athlete.');
  const drafts = saver.drafts();
  modal('<h2>Review saved results</h2><p class="subtle">Another save may have changed this workout. Compare these database values with your edits below before choosing to keep your edits.</p>' + workout.exercises.map(ex => '<h3>' + esc(ex.exercise_name) + '</h3>' + ex.setLogs.map(set => '<p>Set ' + set.set_number + ': saved ' + esc(formattedSet(set, ex.tracking_type)) + (drafts[ex.id + ':' + set.set_number] ? ' · your edit ' + esc(formattedSet(drafts[ex.id + ':' + set.set_number], ex.tracking_type)) : '') + '</p>').join('')).join('') + '<p>Saved RPE: ' + esc(workout.log.session_rpe ?? '—') + ' · Notes: ' + esc(workout.log.athlete_notes || '—') + '</p><button class="button primary" data-action="confirm-reviewed" data-version="' + esc(workout.log.updated_at) + '">Keep my edits for the next save</button><button class="button ghost" data-action="close-modal">Cancel</button>');
}
async function showExerciseHistory(exerciseId) {
  if (!exerciseId) return toast("This custom exercise has no library history yet.");
  const rows = await getExerciseHistory(state.athlete.id, exerciseId, athleteToken());
  modal('<div class="split"><div><div class="eyebrow">Previous performance</div><h2>Exercise history</h2></div><button class="button small ghost" data-action="close-modal">×</button></div>' +
    (rows.map((row) => '<div class="previous-line"><strong>' + shortDate(row.session_date) + "</strong><span>" + esc(row.summary || "No result") + "</span></div>").join("") || "<p class='subtle'>No completed history yet.</p>"));
}
async function openWorkoutForSession(sessionId) {
  const log = await startWorkout(state.athlete.id, sessionId, athleteToken());
  go("workout/" + log.id);
}
function copyPrior(exerciseId) {
  const rows = [...document.querySelectorAll('[data-exercise="' + exerciseId + '"]')];
  rows.forEach((row, index) => {
    if (!index) return;
    const source = rows[index - 1];
    row.querySelectorAll("[data-set-input]").forEach((input) => {
      const matching = source.querySelector('[data-field="' + input.dataset.field + '"]');
      if (matching && !input.value) { input.value = matching.value; scheduleSave(row, false); }
    });
  });
}
async function saveAthlete(form) {
  const id = form.dataset.athlete, access = coachToken(), values = new FormData(form);
  const firstName = String(values.get("first_name") || "").trim();
  const lastName = String(values.get("last_name") || "").trim();
  if (!firstName || !lastName) throw new Error("Enter both a first and last name.");
  const body = {first_name:firstName,last_name:lastName,active:Boolean(values.get("active")),role:"athlete"};
  let athleteId = id;
  if (id) {
    await db.update("profiles", {id:"eq." + id}, body, access);
    await db.remove("athlete_teams", {athlete_id:"eq." + id}, access);
  } else {
    const created = await db.insert("profiles", body, access);
    athleteId = created[0].id;
  }
  const teams = values.getAll("teams").map((teamId) => ({athlete_id:athleteId,team_id:teamId}));
  if (teams.length) await db.insert("athlete_teams", teams, access);
  toast("Athlete saved");
  go("coach/athletes");
}
async function saveExercise(form) {
  const id = form.dataset.exercise, values = new FormData(form), access = coachToken();
  const body = {name:values.get("name"),category:values.get("category"),tracking_type:values.get("tracking_type"),video_url:values.get("video_url") || null,default_instructions:values.get("instructions") || null,active:Boolean(values.get("active"))};
  if (id) await db.update("exercises", {id:"eq." + id}, body, access);
  else await db.insert("exercises", body, access);
  toast("Exercise saved");
  go("coach/exercises");
}
async function quickExercise(form) {
  const values = new FormData(form), access = coachToken();
  const created = await db.insert("exercises", {name:values.get("name"),category:values.get("category"),tracking_type:values.get("tracking_type"),active:true}, access);
  const exercise = created[0];
  state.builder.exercises.push(exercise);
  state.builder.entries.push(blankEntry(exercise));
  closeModal();
  builder();
}
async function quickTeam(form) {
  const values = new FormData(form), name = String(values.get("name") || "").trim(), ageGroup = String(values.get("age_group") || ""), access = coachToken();
  if (!name) throw new Error("Enter a team name.");
  if (!validAgeGroup(ageGroup)) throw new Error("Choose an age group for this team.");
  const existing = await db.list("teams", {select:"id,name,age_group,active",name:"eq." + name,age_group:"eq." + ageGroup,limit:"1"}, access);
  let created;
  if (existing[0]) {
    if (existing[0].active) throw new Error("A team with that name already exists.");
    created = await db.update("teams", {id:"eq." + existing[0].id}, {active:true,age_group:ageGroup}, access);
    toast("Removed team restored");
  } else {
    created = await db.insert("teams", {name,age_group:ageGroup,active:true}, access);
    toast("Team created");
  }
  // Was route-matched against the hash before the dashboard could open this same builder in a
  // modal without ever changing the hash; state.builder.kind is the reliable signal either way.
  if (state.builder?.kind === "session") state.builder.teams.push(created[0]);
  closeModal();
  return state.builder?.kind === "session" ? builder() : render();
}
async function saveTeam(form) {
  const values = new FormData(form);
  const ageGroup = String(values.get("age_group") || "");
  if (!validAgeGroup(ageGroup)) throw new Error("Choose an age group for this team.");
  await db.update("teams", {id:"eq." + form.dataset.team}, {name:values.get("name"),age_group:ageGroup,active:Boolean(values.get("active"))}, coachToken());
  toast("Team saved");
  go("coach/athletes");
}
async function deleteSession(form) {
  await db.remove("programmed_sessions", {id:"eq." + form.dataset.session}, coachToken());
  closeModal();
  toast("Session deleted");
  go("coach/sessions");
}
async function archiveAthlete(form) {
  await db.update("profiles", {id:"eq." + form.dataset.athlete}, {active:false}, coachToken());
  closeModal();
  toast("Athlete archived");
  go("coach/athletes");
}
async function deleteAthlete(form) {
  const athleteId = form.dataset.athlete, access = coachToken();
  const logs = await db.list("workout_logs", {select:"id",athlete_id:"eq." + athleteId,limit:"1"}, access);
  if (logs.length) throw new Error("This athlete now has workout history and cannot be permanently deleted. Archive them instead.");
  await db.remove("athlete_teams", {athlete_id:"eq." + athleteId}, access);
  await db.remove("session_assignments", {athlete_id:"eq." + athleteId}, access);
  await db.remove("profiles", {id:"eq." + athleteId}, access);
  closeModal();
  toast("Athlete deleted");
  go("coach/athletes");
}
async function archiveTeam(form) {
  await db.update("teams", {id:"eq." + form.dataset.team}, {active:false}, coachToken());
  closeModal();
  toast("Team archived");
  go("coach/athletes");
}
async function deleteTeam(form) {
  const teamId = form.dataset.team, access = coachToken();
  const [memberships, hasFutureAssignment] = await Promise.all([
    db.list("athlete_teams", {select:"athlete_id",team_id:"eq." + teamId,limit:"1"}, access),
    teamHasFutureAssignment(teamId, access),
  ]);
  if (memberships.length || hasFutureAssignment) throw new Error("This team now has athlete memberships or a current/future assignment. Archive it instead.");
  await db.remove("teams", {id:"eq." + teamId}, access);
  closeModal();
  toast("Team deleted");
  go("coach/athletes");
}
function captureBuilder() {
  const form = document.querySelector('[data-form="builder"]');
  if (!form || !state.builder) return;
  const values = new FormData(form), b = state.builder;
  b.name = values.get("name") || "";
  b.description = values.get("description") || "";
  b.sessionType = values.get("session_type") || inferredSessionType(b);
  b.sessionTypeManual = form.querySelector("[data-session-type]")?.dataset.manual === "true";
  b.date = values.get("date") || b.date;
  b.duration = values.get("duration") || "";
  b.teamId = values.get("team") || "";
  b.assignmentIds = values.getAll("athletes");
  b.all = Boolean(values.get("everyone"));
  b.entries = b.entries.map((old, index) => {
    const exercise = b.exercises.find((item) => item.id === values.get("exercise_id_" + index));
    return {...old, exercise_id:exercise?.id || "", exercise_name:exercise?.name || "", tracking_type:exercise?.tracking_type || old.tracking_type, superset_group:values.get("superset_" + index) || "",
      sets:values.get("sets_" + index) || 3, prescribed_reps:values.get("reps_" + index) || "", prescribed_load_kg:values.get("load_" + index) || "",
      prescribed_percent:values.get("percent_" + index) || "", target_rpe:values.get("rpe_" + index) || "", target_rir:values.get("rir_" + index) || "", rest_seconds:values.get("rest_" + index) || "",
      tempo:values.get("tempo_" + index) || "", coach_notes:values.get("notes_" + index) || "", instructions:values.get("instructions_" + index) || "", video_url:values.get("video_" + index) || "", custom_unit:values.get("unit_" + index) || ""};
  });
}
async function coachAthleteHistory(athleteId) {
  const profile = await db.single("profiles", {select:"id,first_name,last_name,name",id:"eq." + athleteId}, coachToken());
  const logs = await getWorkoutHistory(athleteId, coachToken());
  shell('<section class="page-head"><div class="eyebrow">Athlete history</div><h1>' + esc(athleteFullName(profile)) + '</h1><p class="subtle">Completed sessions only.</p></section>' +
    (logs.map((log) => '<button class="list-button" data-action="review-log" data-log="' + esc(log.id) + '"><span><strong>' + esc(log.session_name) + '</strong><br><span class="muted">' + shortDate(log.session_date) + (log.session_rpe != null ? " · RPE " + log.session_rpe : "") + '</span></span><span>›</span></button>').join("") || empty("No completed workouts yet.")), true);
}
async function eventAction(action, element) {
  if (action === "reload") return render();
  if (action === "select-athlete") {
    const athletes = await getActiveAthletes(athleteToken());
    state.athlete = athletes.find((athlete) => athlete.id === element.dataset.id);
    if (!state.athlete) throw new Error("That athlete is no longer active.");
    localStorage.setItem(athleteKey, state.athlete.id);
    state.athleteTeams = await getAthleteTeams(state.athlete.id, athleteToken());
    return go("today");
  }
  if (action === "choose-age-group") return athleteAccess(element.dataset.ageGroup);
  if (action === "select-team") return athletePicker(element.dataset.team);
  if (action === "choose-another-team") return athleteTeamPicker();
  if (action === "change-athlete") { localStorage.removeItem(athleteKey); state.athlete = null; return athleteTeamPicker(); }
  if (action === "change-age-group") { clearAthleteAgeGroup(); return athleteAccess(); }
  if (action === "calendar-prev" || action === "calendar-next") {
    const params = route().params;
    const month = validMonth(params.get("month"));
    params.set("month", shiftMonth(month, action === "calendar-prev" ? -1 : 1));
    return go((element.dataset.calendarRoute || "profile") + "?" + params.toString());
  }
  if (action === "reset-dashboard-filters") return go("coach/dashboard?month=" + validMonth(route().params.get("month")));
  if (action === "sessions-page") return go(sessionsUrl(route().params, {page: element.dataset.page}));
  if (action === "dup-select-week") {
    const week = weekBounds(state.duplicate.sourceStart || day());
    state.duplicate.sourceStart = week.start; state.duplicate.sourceEnd = week.end;
    state.duplicate.preview = null; state.duplicate.error = "";
    return renderDuplicatePeriod();
  }
  if (action === "dup-preview") {
    const d = state.duplicate;
    try {
      d.error = "";
      d.preview = await previewDuplication(d.sourceStart, d.sourceEnd, d.destinationStart, d.sourceTeamId || null, coachToken());
      d.excluded = new Set();
    } catch (error) { d.error = error.message; d.preview = null; }
    return renderDuplicatePeriod();
  }
  if (action === "dup-confirm") {
    const d = state.duplicate;
    if (d.busy) return;
    d.busy = true; renderDuplicatePeriod();
    try {
      d.result = await duplicateTrainingPeriod(d.sourceStart, d.sourceEnd, d.destinationStart, d.conflictMode, [...d.excluded], d.destinationTeamId || null, d.sourceTeamId || null, coachToken());
      d.preview = null;
    } catch (error) { d.error = error.message; } finally { d.busy = false; }
    return renderDuplicatePeriod();
  }
  if (action === "dup-cancel") { state.duplicate.preview = null; state.duplicate.error = ""; return renderDuplicatePeriod(); }
  if (action === "dup-reset") { state.duplicate = null; return coachDuplicatePeriod(); }
  if (action === "pick-combo") { selectComboOption(element.closest("[data-combo]"), element); return; }
  if (action === "edit-session-modal") return editSessionModal(element.dataset.session);
  if (action === "open-calendar-session") {
    if (element.dataset.log) return go("workout/" + element.dataset.log);
    return athleteSessionPreview(element.dataset.session);
  }
  if (action === "start-workout") return openWorkoutForSession(element.dataset.session);
  if (action === "open-workout") return go("workout/" + element.dataset.log);
  if (action === "edit-results") return go('workout/' + element.dataset.log + '?edit=1');
  if (action === "retry-workout") return state.saver?.log.status === 'completed' ? finishModal(state.saver.log.id) : pushDrafts();
  if (action === "review-saved") return reviewSavedResults();
  if (action === "confirm-reviewed") {
    localStorage.setItem(state.saver.versionKey, element.dataset.version);
    state.saver.revision = element.dataset.version;
    state.saver.log.updated_at = element.dataset.version;
    state.saver.conflict = false;
    closeModal();
    return finishModal(state.saver.log.id);
  }
  if (action === "copy-previous") return copyPrior(element.dataset.exercise);
  if (action === "exercise-history") return showExerciseHistory(element.dataset.libraryExercise);
  if (action === "finish-workout") {
    captureSets();
    return finishModal(element.dataset.log);
  }
  if (action === "close-modal") return closeModal();
  if (action === "coach-signout") {
    try { await auth.signOut(coachToken()); } catch (error) { console.warn(error); }
    localStorage.removeItem(coachKey); state.coachSession = null; state.coachProfile = null; return go("today");
  }
  if (action === "review-session") return go("coach/review/" + element.dataset.session);
  if (action === "review-log") return go("coach/log/" + element.dataset.log);
  if (action === "edit-session") return go("coach/session/" + element.dataset.session);
  if (action === "delete-session") return deleteSessionModal(element.dataset.session, element.dataset.name);
  if (action === "edit-template") return go("coach/template/" + element.dataset.template);
  if (action === "edit-athlete") return go("coach/athlete/" + element.dataset.athlete);
  if (action === "archive-athlete") return archiveAthleteModal(element.dataset.athlete, element.dataset.name);
  if (action === "delete-athlete") return deleteAthleteModal(element.dataset.athlete, element.dataset.name);
  if (action === "coach-athlete-history") return go("coach/athlete-history/" + element.dataset.athlete);
  if (action === "edit-team") return go("coach/team/" + element.dataset.team);
  if (action === "archive-team") return archiveTeamModal(element.dataset.team, element.dataset.name);
  if (action === "delete-team") return deleteTeamModal(element.dataset.team, element.dataset.name);
  if (action === "edit-exercise") return go("coach/exercise/" + element.dataset.exercise);
  if (action === "new-exercise") { captureBuilder(); return newExerciseModal(); }
  if (action === "new-team") { captureBuilder(); return newTeamModal(); }
  if (action === "add-entry") {
    captureBuilder();
    const first = state.builder.exercises[0];
    if (!first) throw new Error("Create an exercise before adding it to a workout.");
    state.builder.entries.push(blankEntry(first)); return builder();
  }
  if (action === "remove-entry") {
    captureBuilder();
    state.builder.entries.splice(Number(element.dataset.index), 1);
    if (!state.builder.entries.length && state.builder.exercises.length) state.builder.entries.push(blankEntry(state.builder.exercises[0]));
    return builder();
  }
  if (action === "move-entry") {
    captureBuilder();
    const index = Number(element.dataset.index), next = index + Number(element.dataset.direction);
    if (next >= 0 && next < state.builder.entries.length) {
      const value = state.builder.entries[index]; state.builder.entries[index] = state.builder.entries[next]; state.builder.entries[next] = value;
    }
    return builder();
  }
}
document.addEventListener("click", (event) => {
  if (state.submitting && event.target.closest('button,a')) { event.preventDefault(); return; }
  const target = event.target.closest("[data-action]");
  if (!target || target.disabled) return;
  event.preventDefault();
  eventAction(target.dataset.action, target).catch(failure);
});
document.addEventListener("input", (event) => {
  const input = event.target.closest("[data-set-input]");
  if (input) scheduleSave(input.closest("[data-set-row]"), false);
  const feedbackForm = event.target.closest('[data-form="finish"]');
  if (feedbackForm) {
    const values = new FormData(feedbackForm);
    try { localStorage.setItem('cbi-feedback-' + feedbackForm.dataset.log, JSON.stringify({rpe:values.get('rpe'),notes:values.get('notes')})); }
    catch { feedbackForm.querySelector('[data-submit-status]').textContent = 'Keep this page open: device storage is unavailable.'; }
  }
  if (event.target.matches("[data-quick-search]")) {
    const search = event.target.value.trim().toLowerCase();
    const cards = document.querySelectorAll(event.target.dataset.quickSearch);
    cards.forEach((card) => card.classList.toggle("hidden", !card.dataset.search.includes(search)));
    const empty = event.target.parentElement.querySelector("[data-quick-search-empty]");
    if (empty) empty.classList.toggle("hidden", [...cards].some((card) => !card.classList.contains("hidden")));
  }
  const comboInput = event.target.closest("[data-combo-search]");
  if (comboInput) filterCombo(comboInput);
  if (event.target.matches("[data-builder-name],[data-builder-description]")) {
    const form = event.target.closest('[data-form="builder"]');
    const type = form?.querySelector("[data-session-type]");
    if (form && type && type.dataset.manual !== "true") {
      type.value = inferredSessionType({name:form.querySelector('[name="name"]')?.value, description:form.querySelector('[name="description"]')?.value});
    }
  }
});
document.addEventListener("change", (event) => {
  if (event.target.matches("[data-session-type]")) event.target.dataset.manual = "true";
  if (event.target.matches("[data-dashboard-filter]")) {
    return go(dashboardFilterUrl("coach/dashboard", route().params, {[event.target.dataset.dashboardFilter]: event.target.value, month: route().params.get("month")}));
  }
  if (event.target.matches("[data-session-filter]")) return go(sessionsUrl(route().params, {filter: event.target.value, page: null}));
  if (event.target.matches("[data-session-filter-start]")) return go(sessionsUrl(route().params, {start: event.target.value, page: null}));
  if (event.target.matches("[data-session-filter-end]")) return go(sessionsUrl(route().params, {end: event.target.value, page: null}));
  const dupField = event.target.closest("[data-dup]");
  if (dupField && state.duplicate) {
    state.duplicate[dupField.dataset.dup] = dupField.value;
    state.duplicate.preview = null; state.duplicate.error = "";
    return renderDuplicatePeriod();
  }
  const dupExclude = event.target.closest("[data-dup-exclude]");
  if (dupExclude && state.duplicate) {
    if (dupExclude.checked) state.duplicate.excluded.delete(dupExclude.value);
    else state.duplicate.excluded.add(dupExclude.value);
  }
});
document.addEventListener("focusin", (event) => {
  const comboInput = event.target.closest("[data-combo-search]");
  if (comboInput) filterCombo(comboInput);
});
document.addEventListener("focusout", (event) => {
  const input = event.target.closest("[data-set-input]");
  if (input) scheduleSave(input.closest("[data-set-row]"), true);
  const comboInput = event.target.closest("[data-combo-search]");
  if (comboInput) {
    const list = comboInput.closest("[data-combo]").querySelector("[data-combo-list]");
    setTimeout(() => { list.hidden = true; comboInput.setAttribute("aria-expanded", "false"); }, 150);
  }
});
document.addEventListener("keydown", (event) => {
  const comboInput = event.target.closest("[data-combo-search]");
  if (comboInput) {
    const combo = comboInput.closest("[data-combo]");
    const list = combo.querySelector("[data-combo-list]");
    if (event.key === "ArrowDown") { event.preventDefault(); if (list.hidden) filterCombo(comboInput); moveComboHighlight(combo, 1); return; }
    if (event.key === "ArrowUp") { event.preventDefault(); if (list.hidden) filterCombo(comboInput); moveComboHighlight(combo, -1); return; }
    if (event.key === "Enter" && !list.hidden) {
      const options = [...combo.querySelectorAll(".combo-option")];
      const target = options[Number(combo.dataset.activeIndex || "-1")] || (options.length === 1 ? options[0] : null);
      if (target) { event.preventDefault(); selectComboOption(combo, target); return; }
    }
    if (event.key === "Escape" && !list.hidden) { event.preventDefault(); event.stopPropagation(); list.hidden = true; comboInput.setAttribute("aria-expanded", "false"); return; }
  }
  // A second Escape (or the first, outside a combo) closes the modal — guarded against mid-save for the same reason the backdrop click is.
  if (event.key === "Escape") {
    const backdrop = document.querySelector(".modal-backdrop");
    if (backdrop && !backdrop.querySelector('[data-busy="true"]')) { event.preventDefault(); closeModal(); }
  }
});
document.addEventListener("submit", (event) => {
  const form = event.target;
  if (!form.dataset.form) return;
  event.preventDefault();
  if (form.dataset.busy === 'true') return;
  form.dataset.busy = 'true';
  const buttons = [...form.querySelectorAll('button')];
  buttons.forEach(button => { button.disabled = true; });
  const task = async () => {
    if (form.dataset.form === "coach-login") {
      const values = new FormData(form);
      const session = await auth.signIn(values.get("email"), values.get("password"));
      saveCoachSession(session);
      if (!await checkCoach()) { localStorage.removeItem(coachKey); return coachLogin("This account is not linked to an active coach profile."); }
      return go("coach/dashboard");
    }
    if (form.dataset.form === "athlete-access") {
      const pin = String(new FormData(form).get("pin") || "");
      const ageGroup = form.dataset.ageGroup;
      if (!validAgeGroup(ageGroup)) return athleteAccess();
      const allowed = await verifyAthleteEntryPin(ageGroup, pin);
      if (!allowed) return athleteAccess(ageGroup, "That code is not correct. Try again or ask your coach.");
      localStorage.setItem(athleteAgeGroupKey, ageGroup);
      localStorage.removeItem(athleteKey);
      state.athleteAgeGroup = ageGroup;
      state.athlete = null;
      state.athleteTeams = [];
      saveAthleteSession(await auth.signInAnonymously());
      return go("today");
    }
    if (form.dataset.form === "athlete-access-code") {
      const values = new FormData(form), pin = String(values.get("pin") || ""), confirm = String(values.get("confirm_pin") || "");
      const ageGroup = form.dataset.ageGroup;
      if (!validAgeGroup(ageGroup)) throw new Error("Choose a valid age group.");
      if (!/^[0-9]{4}$/.test(pin)) throw new Error("Enter exactly four digits.");
      if (pin !== confirm) throw new Error("The two codes do not match.");
      await setAthleteEntryPin(ageGroup, pin, coachToken());
      toast(ageGroup + " athlete code saved");
      return go("coach/access-codes");
    }
    if (form.dataset.form === "finish") {
      const status = form.querySelector('[data-submit-status]');
      const values = new FormData(form), saver = state.saver;
      try {
        captureSets();
        state.submitting = true;
        stopRetryLoop();
        form.setAttribute('aria-busy', 'true');
        status.textContent = 'Saving… Keep this page open.';
        saveStatus('Saving…', 'saving');
        // Prevent edits while the submitted snapshot is in flight.
        document.querySelectorAll('[data-set-input]').forEach(input => { input.disabled = true; });
        form.querySelectorAll('input,textarea').forEach(input => { input.readOnly = true; });
        await saver.flush({complete:true,rpe:numeric(values.get('rpe')),notes:values.get('notes')});
        localStorage.removeItem('cbi-feedback-' + form.dataset.log);
        closeModal();
        state.submitting = false;
        toast('Results saved ✓');
        return go('workout/' + form.dataset.log);
      } catch (error) {
        status.textContent = error.code === '40001'
          ? 'This workout changed on another device. Close this dialog and choose Review saved results. Your edits are kept.'
          : 'Could not confirm the save. Your entries are kept. Check your connection and try again.';
        status.className = 'error-box';
        document.querySelectorAll('[data-set-input]').forEach(input => { input.disabled = false; });
      } finally {
        state.submitting = false;
        form.removeAttribute('aria-busy');
        form.querySelectorAll('input,textarea').forEach(input => { input.readOnly = false; });
      }
      return;
    }
    if (form.dataset.form === "builder") return saveBuilder(form);
    if (form.dataset.form === "athlete") return saveAthlete(form);
    if (form.dataset.form === "team") return saveTeam(form);
    if (form.dataset.form === "exercise") return saveExercise(form);
    if (form.dataset.form === "quick-exercise") return quickExercise(form);
    if (form.dataset.form === "quick-team") return quickTeam(form);
    if (form.dataset.form === "delete-session") return deleteSession(form);
    if (form.dataset.form === "archive-athlete") return archiveAthlete(form);
    if (form.dataset.form === "delete-athlete") return deleteAthlete(form);
    if (form.dataset.form === "archive-team") return archiveTeam(form);
    if (form.dataset.form === "delete-team") return deleteTeam(form);
  };
  task().catch(failure).finally(() => { form.dataset.busy = 'false'; buttons.forEach(button => { button.disabled = false; }); });
});
async function render() {
  if (state.submitting) return;
  clearTimeout(state.saveTimer);
  stopRetryLoop();
  if (!configured) {
    shell('<section class="login card hero"><div class="eyebrow">Setup required</div><h1>Connect your database</h1><p class="subtle">Copy <code>web/app-config.example.js</code> to <code>web/app-config.js</code>, then add your Supabase URL and anon key.</p></section>', false);
    return;
  }
  loading();
  const current = route(), pieces = current.path.split("/");
  try {
    if (pieces[0] === "coach") {
      if (pieces[1] === "login") {
        if (await checkCoach()) return go("coach/dashboard");
        return coachLogin();
      }
      if (!await checkCoach()) return coachLogin("Please sign in to access coach tools.");
      if (pieces[1] === "dashboard") return await coachDashboard();
      if (pieces[1] === "access-code" || pieces[1] === "access-codes") return coachAccessCodes();
      if (pieces[1] === "sessions") return await coachSessions();
      if (pieces[1] === "duplicate-period") return await coachDuplicatePeriod();
      if (pieces[1] === "review") return await coachReview(pieces[2]);
      if (pieces[1] === "log") return await coachLogDetail(pieces[2]);
      if (pieces[1] === "session") {
        if (!state.builder || state.builder.kind !== "session" || state.builder.id !== (pieces[2] === "new" ? null : pieces[2]) || state.builder.sourceTemplateId !== current.params.get("template")) await setupBuilder("session", pieces[2] === "new" ? null : pieces[2], current.params.get("template"));
        return builder();
      }
      if (pieces[1] === "templates") return await coachTemplates();
      if (pieces[1] === "template") {
        if (!state.builder || state.builder.kind !== "template" || state.builder.id !== (pieces[2] === "new" ? null : pieces[2])) await setupBuilder("template", pieces[2] === "new" ? null : pieces[2]);
        return builder();
      }
      if (pieces[1] === "athletes") return await coachAthletes();
      if (pieces[1] === "athlete-history") return await coachAthleteHistory(pieces[2]);
      if (pieces[1] === "athlete") return await athleteEditor(pieces[2] === "new" ? null : pieces[2]);
      if (pieces[1] === "team") return await teamEditor(pieces[2]);
      if (pieces[1] === "exercises") return await coachExercises();
      if (pieces[1] === "exercise") return await exerciseEditor(pieces[2] === "new" ? null : pieces[2]);
      return await coachDashboard();
    }
    if (!await checkAthleteSession()) return athleteAccess();
    await restoreAthlete();
    if (pieces[0] === "today") return await athleteToday();
    if (pieces[0] === "workout") return await athleteWorkout(pieces[1]);
    if (pieces[0] === "session") return await athleteSessionPreview(pieces[1]);
    if (pieces[0] === "history") return await athleteHistory();
    if (pieces[0] === "profile") return await athleteProfile();
    return await athleteToday();
  } catch (error) {
    console.error(error);
    shell('<section class="card"><div class="eyebrow">Something went wrong</div><h1>We could not load this screen.</h1><p class="subtle">' + esc(error.message) + '</p><button class="button primary" data-action="reload">Try again</button></section>', pieces[0] === "coach");
  }
}
window.addEventListener("hashchange", render);
window.addEventListener("beforeunload", event => {
  if (state.submitting || outstandingDrafts().length) { event.preventDefault(); event.returnValue = ''; }
});
window.addEventListener("online", () => { pushDrafts().catch(() => {}); });
if ("serviceWorker" in navigator) navigator.serviceWorker.register("./sw.js").catch((error) => console.warn("Service worker unavailable", error));
render();
