const { z } = require("zod");
const repository = require("./manager.repository");
const teamRepository = require("../team/team.repository");
const logistics = require("../logistics/logistics.repository");
const { serializeRequest } = require("../logistics/logistics.serializer");
const { serializeTeam } = require("../team/team.controller");
const { query } = require("../../config/db");
const { HttpError } = require("../../shared/http-error");
const { logoPath } = require("../../shared/team-logo");
const { storeLogo } = require("../../shared/store-logo");
const { SPORTS, AGE_CATEGORIES } = require("../../shared/constants");
const crypto = require("crypto");
const bcrypt = require("bcryptjs");
const authRepository = require("../auth/auth.repository");
const notify = require("../../shared/mail/notify");
const { teamDetails, ensureEditionOpen } = require("../team/team-details");

const teamPatch = z.object({
  name: z.string().trim().min(2).max(120).optional(),
  sport: z.enum(SPORTS).optional(),
  country: z
    .string()
    .trim()
    .toUpperCase()
    .regex(/^[A-Z]{2}$/)
    .optional(),
  city: z.string().trim().max(120).nullish(),
  logo: z.string().max(450_000).nullable().optional(),
});

async function dashboard(_req, res, next) {
  try {
    const d = await logistics.dashboard();
    const by = d.byStatus;
    const n = (status) => by[status] || 0;
    const { rows: review } = await query(`SELECT count(*)::int AS n FROM team_profiles WHERE roster_status = 'submitted'`);
    res.json({
      data: {
        byStatus: by,
        totals: {
          requests: Object.values(by).reduce((a, b) => a + b, 0),
          active: n("new") + n("in_review") + n("quoted") + n("confirmed"),
          awaitingAction: n("new") + n("in_review"),
          confirmed: n("confirmed"),
          travellers: d.travellers,
          teams: d.teams,
          rostersToReview: review[0].n,
        },
        recent: d.recent.map((row) => serializeRequest(row)),
        upcoming: d.upcoming.map((row) => serializeRequest(row)),
      },
    });
  } catch (error) {
    next(error);
  }
}

async function listTeams(req, res, next) {
  try {
    const rows = await repository.listTeams(req.query.q);
    res.json({
      data: rows.map((row) => ({
        id: row.id,
        name: row.name,
        sport: row.sport,
        country: row.country,
        city: row.city,
        logoPath: logoPath(row.id, row.logo_updated_at, row.logo_url),
        createdAt: row.created_at,
        adminName: row.admin_name,
        adminEmail: row.admin_email,
        accountStatus: row.account_status || "active",
        requestCount: row.request_count,
        pendingCount: row.pending_count,
        rosterStatus: row.roster_status,
      })),
    });
  } catch (error) {
    next(error);
  }
}

async function getTeam(req, res, next) {
  try {
    const id = z.uuid().parse(req.params.id);
    const team = await teamRepository.getTeam(id);
    if (!team) throw new HttpError(404, "Team not found");
    const [admins, requests, counts] = await Promise.all([
      teamRepository.getAdmins(id),
      logistics.listRequests({ teamProfileId: id, limit: 100 }),
      logistics.statusCounts(id),
    ]);
    res.json({
      data: {
        ...serializeTeam(team),
        admins: admins.map((a) => ({
          id: a.account_id,
          name: a.name,
          email: a.email,
          accountStatus: a.account_status,
        })),
        requestCounts: counts,
        requests: requests.rows.map((row) => serializeRequest(row)),
      },
    });
  } catch (error) {
    next(error);
  }
}

async function updateTeam(req, res, next) {
  try {
    const id = z.uuid().parse(req.params.id);
    const input = teamPatch.parse(req.body);
    const patch = { ...input, logo: await storeLogo(id, input.logo) };
    await teamRepository.updateTeam(id, patch);
    req.params.id = id;
    return getTeam(req, res, next);
  } catch (error) {
    next(error);
  }
}

async function setTeamStatus(req, res, next) {
  try {
    const id = z.uuid().parse(req.params.id);
    const { status } = z.object({ status: z.enum(["active", "disabled"]) }).parse(req.body);
    if (!(await teamRepository.getTeam(id))) throw new HttpError(404, "Team not found");
    await repository.setTeamAccountStatus(id, status);
    req.params.id = id;
    return getTeam(req, res, next);
  } catch (error) {
    next(error);
  }
}

async function deleteTeam(req, res, next) {
  try {
    await repository.deleteTeam(z.uuid().parse(req.params.id));
    res.status(204).end();
  } catch (error) {
    next(error);
  }
}

const optionalText = (max) => z.string().trim().max(max).optional().transform((v) => v || null);
const createTeamBody = z.object({
  teamName: z.string().trim().min(2, "Enter the team name").max(120),
  sport: z.enum(SPORTS, { error: "Choose a sport" }),
  country: z.string().trim().toUpperCase().regex(/^[A-Z]{2}$/, "Choose a country"),
  city: optionalText(120),
  adminName: z.string().trim().min(2, "Enter the team admin's name").max(120),
  adminEmail: z.string().trim().toLowerCase().email("Enter a valid email").max(254),
  // "invite": the admin gets an email to choose their own password. "password": the manager sets one now.
  access: z.enum(["invite", "password"]).default("invite"),
  password: z.string().min(8, "Use at least 8 characters").max(128).optional(),
  ...teamDetails,
});

async function createTeam(req, res, next) {
  try {
    const b = createTeamBody.parse(req.body);
    if (b.access === "password" && !b.password) throw new HttpError(400, "Enter a password of at least 8 characters, or choose to email an invite");
    await ensureEditionOpen(b.editionId);
    if (await authRepository.emailInUse(b.adminEmail)) throw new HttpError(409, "An account already exists for this email");
    if (await authRepository.teamNameInUse(b.teamName)) throw new HttpError(409, "A team with this name is already registered");
    const invite = b.access === "invite";
    let user;
    try {
      user = await authRepository.createTeamAdmin({
        teamName: b.teamName, name: b.adminName, email: b.adminEmail,
        passwordHash: await bcrypt.hash(invite ? crypto.randomBytes(24).toString("base64url") : b.password, 12),
        sport: b.sport, country: b.country, city: b.city,
        editionId: b.editionId, ageCategory: b.ageCategory, coachName: b.coachName, coachEmail: b.coachEmail, coachPhone: b.coachPhone,
        passwordSet: !invite,
      });
    } catch (error) {
      if (error.code === "23505")
        throw new HttpError(409, /team_profiles/.test(error.constraint || "") ? "A team with this name is already registered" : "An account already exists for this email");
      throw error;
    }
    const account = { id: user.id, email: user.email, name: user.name, account_type: "team_admin" };
    if (invite) notify.sendTeamInvite({ account, teamName: user.team.name, invitedBy: req.user.name });
    else { notify.sendVerification(account); notify.teamRegistered({ team: user.team, admin: { name: user.name, email: user.email } }); }
    req.params.id = user.team.id;
    res.status(201);
    return getTeam(req, res, next);
  } catch (error) {
    next(error);
  }
}

const teamOptions = (_req, res) => res.json({ data: { sports: SPORTS, ageCategories: AGE_CATEGORIES } });

async function updateMe(req, res, next) {
  try {
    const { fullName } = z
      .object({ fullName: z.string().trim().min(2).max(120) })
      .parse(req.body);
    await repository.updateManagerName(req.user.id, fullName);
    res.json({
      user: { id: req.user.id, email: req.user.email, name: fullName, role: "manager" },
    });
  } catch (error) {
    next(error);
  }
}

module.exports = {
  dashboard,
  listTeams,
  getTeam,
  updateTeam,
  setTeamStatus,
  deleteTeam,
  createTeam,
  teamOptions,
  updateMe,
};
