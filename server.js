const express = require("express");
const helmet = require("helmet");
const cors = require("cors");
const rateLimit = require("express-rate-limit");
const bcrypt = require("bcryptjs");
const jwt = require("jsonwebtoken");
const { Pool } = require("pg");
const fs = require("fs");
const path = require("path");

const app = express();
const PORT = process.env.PORT || 10000;
const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: process.env.NODE_ENV === "production" ? { rejectUnauthorized: false } : false
});

app.use(helmet({ crossOriginResourcePolicy: { policy: "cross-origin" } }));
const allowedOrigins = (process.env.FRONTEND_ORIGIN || "http://localhost:10000")
  .split(",").map(x => x.trim());
const corsForExternalOrigins = cors({
  origin(origin, callback) {
    if (!origin || allowedOrigins.includes(origin)) return callback(null, true);
    return callback(new Error("Origin not allowed"));
  },
  methods: ["GET", "POST", "PATCH", "OPTIONS"],
  allowedHeaders: ["Content-Type", "Authorization"]
});
app.use((req, res, next) => {
  const origin = req.get("origin");
  if (origin) {
    try {
      // The portal frontend and API are served by this same Render service.
      if (new URL(origin).host === req.get("host")) return next();
    } catch (_) {}
  }
  return corsForExternalOrigins(req, res, next);
});
app.use(express.json({ limit: "250kb" }));
app.use(rateLimit({ windowMs: 15 * 60 * 1000, limit: 120, standardHeaders: true }));

const roles = {
  super_admin: ["*"],
  admin_staff: ["dashboard:read", "applications:read", "applications:review", "announcements:write"],
  teacher: ["dashboard:read", "students:read", "attendance:write", "results:write"],
  student: ["student:self"],
  parent: ["parent:children"],
  skills_applicant: ["skills:self"],
  clinical_staff: ["clinical:enquiries"]
};

function signToken(user) {
  return jwt.sign(
    { sub: user.id, role: user.role, email: user.email },
    process.env.JWT_SECRET,
    { expiresIn: process.env.JWT_EXPIRES_IN || "8h", issuer: "mtscc-api", audience: "mtscc-portals" }
  );
}

async function auth(req, res, next) {
  try {
    const header = req.headers.authorization || "";
    const token = header.startsWith("Bearer ") ? header.slice(7) : "";
    if (!token) return res.status(401).json({ error: "Authentication required" });
    const decoded = jwt.verify(token, process.env.JWT_SECRET, {
      issuer: "mtscc-api", audience: "mtscc-portals"
    });
    const { rows } = await pool.query(
      "SELECT id, full_name, email, role, status FROM users WHERE id=$1",
      [decoded.sub]
    );
    if (!rows[0] || rows[0].status !== "active") {
      return res.status(401).json({ error: "Account unavailable" });
    }
    req.user = rows[0];
    next();
  } catch {
    return res.status(401).json({ error: "Invalid or expired session" });
  }
}

function permit(...allowed) {
  return (req, res, next) => {
    if (req.user.role === "super_admin" || allowed.includes(req.user.role)) return next();
    return res.status(403).json({ error: "Insufficient permissions" });
  };
}

async function audit(actor, action, entityType, entityId, metadata = {}) {
  await pool.query(
    `INSERT INTO audit_logs(actor_user_id,action,entity_type,entity_id,metadata)
     VALUES($1,$2,$3,$4,$5)`,
    [actor || null, action, entityType, entityId || null, JSON.stringify(metadata)]
  );
}

function cleanString(value, max = 500) {
  return typeof value === "string" ? value.trim().slice(0, max) : "";
}
function validEmail(value) {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value || "");
}

app.get("/api/health", async (_req, res) => {
  try {
    await pool.query("SELECT 1");
    res.json({ status: "ok", service: "MTSCC API", database: "connected" });
  } catch {
    res.status(503).json({ status: "degraded", database: "unavailable" });
  }
});

app.post("/api/auth/login", rateLimit({ windowMs: 15 * 60 * 1000, limit: 10 }), async (req, res) => {
  try {
    const email = cleanString(req.body.email, 254).toLowerCase();
    const password = typeof req.body.password === "string" ? req.body.password : "";
    if (!validEmail(email) || password.length < 8) {
      return res.status(400).json({ error: "Enter a valid email and password" });
    }
    const { rows } = await pool.query(
      "SELECT id,full_name,email,role,status,password_hash FROM users WHERE email=$1",
      [email]
    );
    const user = rows[0];
    if (!user || user.status !== "active" || !user.password_hash ||
        !(await bcrypt.compare(password, user.password_hash))) {
      return res.status(401).json({ error: "Invalid credentials or inactive account" });
    }
    await audit(user.id, "login", "user", user.id);
    res.json({
      token: signToken(user),
      user: { id: user.id, fullName: user.full_name, email: user.email, role: user.role }
    });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: "Unable to sign in" });
  }
});

app.get("/api/auth/me", auth, (req, res) => {
  res.json({ user: req.user, permissions: roles[req.user.role] || [] });
});

/* Public application intake. It stores application data only, never creates
   privileged user accounts. Admins approve applications separately. */
app.post("/api/applications", rateLimit({ windowMs: 60 * 60 * 1000, limit: 20 }), async (req, res) => {
  try {
    const type = cleanString(req.body.applicationType, 32);
    const fullName = cleanString(req.body.fullName, 180);
    const email = cleanString(req.body.email, 254).toLowerCase();
    const phone = cleanString(req.body.phone, 40);
    const allowedTypes = ["staff","teacher","student","parent_access","skills","clinical_enquiry"];
    if (!allowedTypes.includes(type) || fullName.length < 2 || !validEmail(email)) {
      return res.status(400).json({ error: "Check required fields and application type" });
    }
    const payload = req.body.payload && typeof req.body.payload === "object" &&
      !Array.isArray(req.body.payload) ? req.body.payload : {};
    const { rows } = await pool.query(
      `INSERT INTO applications(application_type,full_name,email,phone,payload)
       VALUES($1,$2,$3,$4,$5) RETURNING id,application_type,status,created_at`,
      [type, fullName, email, phone, JSON.stringify(payload)]
    );
    if (type === "clinical_enquiry") {
      await pool.query(
        `INSERT INTO clinical_enquiries(application_id,enquiry_area)
         VALUES($1,$2)`,
        [rows[0].id, cleanString(payload.area, 100) || "General enquiry"]
      );
    }
    res.status(201).json({
      message: "Application received for administrative review",
      application: rows[0]
    });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: "Unable to receive application" });
  }
});

app.get("/api/admin/summary", auth, permit("super_admin","admin_staff"), async (_req, res) => {
  try {
    const { rows } = await pool.query(
      `SELECT application_type, status, COUNT(*)::int AS total
       FROM applications GROUP BY application_type,status ORDER BY application_type,status`
    );
    res.json({ counts: rows });
  } catch (e) {
    res.status(500).json({ error: "Unable to load dashboard" });
  }
});

app.get("/api/admin/applications", auth, permit("super_admin","admin_staff"), async (req, res) => {
  const status = ["pending","under_review","approved","rejected"].includes(req.query.status)
    ? req.query.status : null;
  const type = ["staff","teacher","student","parent_access","skills","clinical_enquiry"].includes(req.query.type)
    ? req.query.type : null;
  const { rows } = await pool.query(
    `SELECT id,application_type,full_name,email,phone,payload,status,created_at
     FROM applications WHERE ($1::text IS NULL OR status=$1)
       AND ($2::text IS NULL OR application_type=$2)
     ORDER BY created_at DESC LIMIT 200`,
    [status,type]
  );
  res.json({ applications: rows });
});

app.patch("/api/admin/applications/:id", auth, permit("super_admin","admin_staff"), async (req, res) => {
  const status = cleanString(req.body.status, 20);
  const note = cleanString(req.body.note, 2000);
  if (!["under_review","approved","rejected"].includes(status)) {
    return res.status(400).json({ error: "Invalid review status" });
  }
  const { rows } = await pool.query(
    `UPDATE applications SET status=$1, reviewer_note=$2, reviewed_by=$3, reviewed_at=NOW()
     WHERE id=$4 RETURNING id,status`,
    [status,note,req.user.id,req.params.id]
  );
  if (!rows[0]) return res.status(404).json({ error: "Application not found" });
  await audit(req.user.id, "application_reviewed", "application", req.params.id, { status });
  res.json({ application: rows[0] });
});

/* Account creation is restricted to the Super Administrator. New staff,
   teacher, parent and student identities are never self-promoted. */
app.post("/api/admin/users", auth, permit("super_admin"), async (req, res) => {
  try {
    const fullName = cleanString(req.body.fullName, 180);
    const email = cleanString(req.body.email, 254).toLowerCase();
    const role = cleanString(req.body.role, 32);
    const password = typeof req.body.password === "string" ? req.body.password : "";
    const allowedRoles = Object.keys(roles);
    if (fullName.length < 2 || !validEmail(email) || !allowedRoles.includes(role) || password.length < 12) {
      return res.status(400).json({ error: "Name, valid email, allowed role and password of 12+ characters required" });
    }
    const hash = await bcrypt.hash(password, 12);
    const { rows } = await pool.query(
      `INSERT INTO users(full_name,email,role,password_hash,status)
       VALUES($1,$2,$3,$4,'active')
       RETURNING id,full_name,email,role,status`,
      [fullName,email,role,hash]
    );
    await audit(req.user.id, "user_created", "user", rows[0].id, { role });
    res.status(201).json({ user: rows[0] });
  } catch (e) {
    if (e.code === "23505") return res.status(409).json({ error: "Email already exists" });
    console.error(e);
    res.status(500).json({ error: "Unable to create account" });
  }
});

/* Parent dashboard exposes only children with verified parent_student_links. */
app.get("/api/parent/children", auth, permit("parent"), async (req, res) => {
  const { rows } = await pool.query(
    `SELECT s.id,s.admission_number,s.programme,s.class_level,
       COALESCE(a.present_days,0)::int AS present_days,
       COALESCE(a.absent_days,0)::int AS absent_days
     FROM parent_student_links l
     JOIN students s ON s.id=l.student_id
     LEFT JOIN (
       SELECT student_id,
         COUNT(*) FILTER (WHERE status='present') AS present_days,
         COUNT(*) FILTER (WHERE status='absent') AS absent_days
       FROM attendance GROUP BY student_id
     ) a ON a.student_id=s.id
     WHERE l.parent_user_id=$1 AND l.verified_at IS NOT NULL`,
    [req.user.id]
  );
  res.json({ children: rows });
});

app.get("/api/parent/children/:id/results", auth, permit("parent"), async (req, res) => {
  const { rows } = await pool.query(
    `SELECT r.subject,r.term,r.score,r.teacher_note
     FROM academic_results r
     JOIN parent_student_links l ON l.student_id=r.student_id
     WHERE l.parent_user_id=$1 AND l.student_id=$2
       AND l.verified_at IS NOT NULL AND r.published=TRUE
     ORDER BY r.term,r.subject`,
    [req.user.id,req.params.id]
  );
  res.json({ results: rows });
});

app.get("/api/teacher/students", auth, permit("teacher","admin_staff"), async (_req, res) => {
  const { rows } = await pool.query(
    "SELECT id,admission_number,programme,class_level,status FROM students ORDER BY admission_number LIMIT 500"
  );
  res.json({ students: rows });
});

app.post("/api/teacher/attendance", auth, permit("teacher"), async (req, res) => {
  const { studentId, date, status } = req.body || {};
  if (!studentId || !/^\d{4}-\d{2}-\d{2}$/.test(date || "") ||
      !["present","absent","late","excused"].includes(status)) {
    return res.status(400).json({ error: "Invalid attendance record" });
  }
  const { rows } = await pool.query(
    `INSERT INTO attendance(student_id,attendance_date,status,recorded_by)
     VALUES($1,$2,$3,$4)
     ON CONFLICT(student_id,attendance_date)
     DO UPDATE SET status=EXCLUDED.status,recorded_by=EXCLUDED.recorded_by
     RETURNING id`,
    [studentId,date,status,req.user.id]
  );
  await audit(req.user.id, "attendance_recorded", "attendance", rows[0].id);
  res.status(201).json({ success: true });
});

app.post("/api/teacher/results", auth, permit("teacher"), async (req, res) => {
  const { studentId, subject, term, score, teacherNote } = req.body || {};
  const numericScore = Number(score);
  if (!studentId || !cleanString(subject,120) || !cleanString(term,60) ||
      !Number.isFinite(numericScore) || numericScore < 0 || numericScore > 100) {
    return res.status(400).json({ error: "Invalid academic result" });
  }
  const { rows } = await pool.query(
    `INSERT INTO academic_results(student_id,subject,term,score,teacher_note)
     VALUES($1,$2,$3,$4,$5) RETURNING id`,
    [studentId,cleanString(subject,120),cleanString(term,60),numericScore,cleanString(teacherNote,2000)]
  );
  await audit(req.user.id, "result_recorded", "academic_result", rows[0].id);
  res.status(201).json({ success: true, resultId: rows[0].id });
});

app.get("/api/clinical/enquiries", auth, permit("clinical_staff","admin_staff"), async (_req, res) => {
  const { rows } = await pool.query(
    `SELECT a.id,a.full_name,a.email,a.phone,a.payload,a.status,a.created_at
     FROM applications a WHERE a.application_type='clinical_enquiry'
     ORDER BY a.created_at DESC LIMIT 200`
  );
  res.json({ enquiries: rows });
});

app.get("/api/announcements", auth, async (_req, res) => {
  const { rows } = await pool.query(
    "SELECT id,title,body,audience,created_at FROM announcements WHERE published=TRUE ORDER BY created_at DESC LIMIT 50"
  );
  res.json({ announcements: rows });
});

app.post("/api/admin/announcements", auth, permit("super_admin","admin_staff"), async (req, res) => {
  const title = cleanString(req.body.title,200);
  const body = cleanString(req.body.body,5000);
  const audience = ["all","students","parents","staff","teachers"].includes(req.body.audience)
    ? req.body.audience : "all";
  if (!title || !body) return res.status(400).json({ error: "Title and message required" });
  const { rows } = await pool.query(
    `INSERT INTO announcements(title,body,audience,published,created_by)
     VALUES($1,$2,$3,TRUE,$4) RETURNING id,title,created_at`,
    [title,body,audience,req.user.id]
  );
  await audit(req.user.id, "announcement_published", "announcement", rows[0].id);
  res.status(201).json({ announcement: rows[0] });
});

app.use(express.static(path.join(__dirname, "public")));
app.get("*", (_req, res) => res.sendFile(path.join(__dirname, "public", "index.html")));

async function bootstrap() {
  if (!process.env.DATABASE_URL || !process.env.JWT_SECRET || process.env.JWT_SECRET.length < 32) {
    throw new Error("DATABASE_URL and a JWT_SECRET of at least 32 characters are required");
  }
  const schema = fs.readFileSync(path.join(__dirname, "schema.sql"), "utf8");
  await pool.query(schema);

  const email = (process.env.ADMIN_EMAIL || "").toLowerCase();
  const password = process.env.ADMIN_PASSWORD || "";
  if (email && password) {
    const existing = await pool.query("SELECT id FROM users WHERE email=$1", [email]);
    if (!existing.rows[0]) {
      const hash = await bcrypt.hash(password, 12);
      await pool.query(
        `INSERT INTO users(full_name,email,role,status,password_hash)
         VALUES($1,$2,'super_admin','active',$3)`,
        [process.env.ADMIN_NAME || "MTSCC Super Administrator",email,hash]
      );
      console.log("Initial Super Administrator created.");
    }
  }

  app.listen(PORT, () => console.log(`MTSCC API listening on ${PORT}`));
}

bootstrap().catch(error => {
  console.error("Startup failed:", error);
  process.exit(1);
});

process.on("SIGTERM", async () => {
  await pool.end();
  process.exit(0);
});
