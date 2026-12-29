# MTSCC Integrated System — Node.js + PostgreSQL + Render

This repository folder is a deployable starter implementation for the MTSCC institutional portals.

## Important preservation rule

Do not replace the existing public website's root `index.html`. It contains the current Pi SDK initialization and Pi authentication callback. This package is a separate Render service and a separate portal frontend. Your existing public homepage and Pi login remain unchanged.

## Portals included

1. Super Admin / Administration
2. Administrative staff application and admin review
3. Teacher / instructor application and teacher role endpoints
4. Student admission-interest application and student records
5. Parent / guardian access request and verified linked-child endpoint
6. Public talent and skills application with category-specific specializations
7. Clinical & Pharmaceutical Center enquiries with restricted clinical staff access

Clinical section is for institutional development enquiries only. Do not collect patient records, diagnoses, prescriptions, treatment notes or dispense medicines through this system. Regulated clinical/pharmaceutical operations require applicable Nigerian approvals and licensed professionals.

## Deploy to Render

1. Create a GitHub repository for the backend (recommended: `mtscc-integrated-system`) or add these files in a new folder/repository.
2. Upload all files and folders, preserving `public/index.html`.
3. In Render, choose **New → Blueprint** and connect the repository containing `render.yaml`.
4. Render provisions a Node web service and PostgreSQL database.
5. Set `ADMIN_EMAIL`, `ADMIN_PASSWORD`, and `ADMIN_NAME` in the Render service environment. Use a unique strong password. Do not put secrets in GitHub.
6. Confirm `DATABASE_URL` is attached from the Render database and `JWT_SECRET` is generated.
7. Deploy. Visit `https://YOUR-SERVICE.onrender.com/api/health`; expected result includes `status: ok` and `database: connected`.
8. Visit the Render service root to use the portal frontend.

## Connect the existing GitHub Pages website

Keep the current root `index.html` intact. Add a navigation link to the new portal after deployment:

```html
<a href="https://YOUR-SERVICE.onrender.com/">Institutional Portals</a>
```

Do not change the existing Pi SDK script, `PI_LOGIN_URL`, token exchange callback, or CSP without a separate tested migration. This portal's username/password accounts are separate from the current Pi login. A later Pi identity-linking flow must verify the Pi access token server-side and map the verified Pi UID to a MTSCC user; never trust a UID supplied by the browser.

## Initial Super Administrator

On first startup, the service creates a Super Admin using `ADMIN_EMAIL` and `ADMIN_PASSWORD` if that email does not already exist. If the account already exists, bootstrap does not reset its password. Create all further accounts through the Super Admin dashboard or an approved invitation workflow. Public application forms never create user accounts.

## API overview

- `GET /api/health`
- `POST /api/auth/login`
- `GET /api/auth/me`
- `POST /api/applications`
- `GET /api/admin/summary` (admin)
- `GET /api/admin/applications` (admin)
- `PATCH /api/admin/applications/:id` (admin)
- `POST /api/admin/users` (super admin only)
- `GET /api/parent/children` (parent, verified links only)
- `GET /api/parent/children/:id/results` (parent, published results only)
- `GET /api/teacher/students` (teacher/admin)
- `POST /api/teacher/attendance` (teacher)
- `POST /api/teacher/results` (teacher)
- `GET /api/clinical/enquiries` (clinical staff/admin)
- `GET /api/announcements`
- `POST /api/admin/announcements` (admin)

## Production hardening still required before live student/health data

- Configure a custom domain and HTTPS.
- Add email verification, password reset, MFA for privileged roles, and session revocation.
- Add verified parent-student linking and a staff workflow to enter admission records.
- Add school-year, class, subject, term, timetable and fee modules.
- Add role-specific attendance/result entry screens and approval workflows.
- Add automated database backups, restore testing, monitoring and retention policy.
- Conduct security testing and Nigerian privacy/legal review (including NDPA obligations).
- Restrict clinical module to non-patient institutional enquiries until licensed systems and governance are approved.
- Configure exact allowed CORS origins after final portal domain is known.

This package is a working foundation, not a claim of regulatory certification or a finished clinical records system.
