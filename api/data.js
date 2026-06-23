const BASE_URL = process.env.POPULI_BASE_URL?.replace(/\/$/, '');
const API_KEY = process.env.POPULI_API_KEY;

const CAMPUSES = [
  { id: 5312, label: 'Online Campus' },
  { id: 6080, label: 'Spanish Online Campus' },
  { id: 5293, label: 'New York Campus' },
  { id: 7137, label: 'Indiana Campus' },
];

async function populiFetch(path) {
  const res = await fetch(`${BASE_URL}${path}`, {
    headers: { Authorization: `Bearer ${API_KEY}`, Accept: 'application/json' },
  });
  if (!res.ok) throw new Error(`Populi ${res.status}: ${await res.text()}`);
  return res.json();
}

async function fetchAllPages(path) {
  const first = await populiFetch(`${path}${path.includes('?') ? '&' : '?'}per_page=500&page=1`);
  let data = first.data || [];
  const pages = first.pages || 1;
  for (let p = 2; p <= pages; p++) {
    const next = await populiFetch(`${path}${path.includes('?') ? '&' : '?'}per_page=500&page=${p}`);
    data = data.concat(next.data || []);
  }
  return data;
}

function groupByCampus(enrollments) {
  const map = {};
  for (const c of CAMPUSES) map[c.id] = { students: new Set(), enrollments: [] };
  for (const e of enrollments) {
    const cid = e.report_data?.course_campus_id;
    if (map[cid]) {
      map[cid].students.add(e.report_data?.student_person_id);
      map[cid].enrollments.push(e);
    }
  }
  return map;
}

function calcGrades(enrollments) {
  const graded = enrollments.filter(
    e => e.report_data?.grade !== null && e.report_data?.grade !== undefined && e.report_data?.grade !== ''
  );
  if (!graded.length) return { avg: null, dist: {} };
  const sum = graded.reduce((s, e) => s + parseFloat(e.report_data.grade), 0);
  const avg = Math.round((sum / graded.length) * 10) / 10;
  const dist = { A: 0, B: 0, C: 0, D: 0, F: 0, P: 0, Other: 0 };
  for (const e of graded) {
    const g = (e.report_data.grade_abbrv || '').toUpperCase();
    if (g.startsWith('A')) dist.A++;
    else if (g.startsWith('B')) dist.B++;
    else if (g.startsWith('C')) dist.C++;
    else if (g.startsWith('D')) dist.D++;
    else if (g === 'F') dist.F++;
    else if (g === 'P') dist.P++;
    else dist.Other++;
  }
  return { avg, dist };
}

export default async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Cache-Control', 's-maxage=60, stale-while-revalidate=120');

  try {
    const termsData = await populiFetch('/academicterms?per_page=10&page=1');
    const terms = (termsData.data || []).slice(0, 3);
    const currentTerm = terms[0];
    const prevTerm = terms[1];

    const [currentEnrollments, prevEnrollments, leadsData, appsData] = await Promise.all([
      fetchAllPages(`/academicterms/${currentTerm.id}/enrollments`),
      prevTerm ? fetchAllPages(`/academicterms/${prevTerm.id}/enrollments`) : Promise.resolve([]),
      populiFetch('/leads?per_page=500&active=true'),
      populiFetch('/applications?per_page=500'),
    ]);

    // ── Alerts ───────────────────────────────────────────────────────────────
    const now = new Date();
    const alerts = [];

    const daysSince = date => date ? Math.floor((now - new Date(date)) / 86400000) : null;

    // 1. Missing grades from previous term
    const missingGrades = prevEnrollments.filter(e => {
      const r = e.report_data;
      return r.course_student_status === 'ENROLLED' && (r.grade === null || r.grade === '');
    });
    if (missingGrades.length > 0) {
      const courses = [...new Set(missingGrades.map(e => e.report_data.full_course_offering_name))];
      alerts.push({
        level: 'high', icon: '📋',
        title: `${missingGrades.length} students missing grades from ${prevTerm?.display_name}`,
        detail: `Grades not yet submitted in: ${courses.slice(0, 3).join(', ')}${courses.length > 3 ? ` +${courses.length - 3} more` : ''}`,
        action: 'Review in Populi → Academics',
        count: missingGrades.length,
        columns: ['Student', 'Course'],
        rows: missingGrades.map(e => [
          e.report_data.student_name,
          e.report_data.full_course_offering_name,
        ]),
      });
    }

    // 2. Students at risk (grade < 70%) in current term
    const atRisk = currentEnrollments.filter(e => {
      const g = parseFloat(e.report_data?.grade);
      return !isNaN(g) && g < 70 && e.report_data?.course_student_status === 'ENROLLED';
    });
    if (atRisk.length > 0) {
      const atRiskStudents = [...new Set(atRisk.map(e => e.report_data?.student_name))];
      alerts.push({
        level: 'high', icon: '⚠️',
        title: `${atRiskStudents.length} student${atRiskStudents.length > 1 ? 's' : ''} at risk — grade below 70%`,
        detail: atRiskStudents.slice(0, 4).join(', ') + (atRiskStudents.length > 4 ? ` +${atRiskStudents.length - 4} more` : ''),
        action: 'Follow up with students',
        count: atRiskStudents.length,
        columns: ['Student', 'Course', 'Grade'],
        rows: atRisk.map(e => [
          e.report_data.student_name,
          e.report_data.full_course_offering_name,
          `${parseFloat(e.report_data.grade).toFixed(1)}%`,
        ]),
      });
    }

    // 3. Applications stalled in-progress > 14 days
    const stalledApps = (appsData.data || []).filter(a => {
      if (a.status !== 'in_progress') return false;
      return daysSince(a.added_at) >= 14;
    }).sort((a, b) => new Date(a.added_at) - new Date(b.added_at));
    if (stalledApps.length > 0) {
      alerts.push({
        level: 'medium', icon: '📝',
        title: `${stalledApps.length} applications stalled — started but not submitted`,
        detail: `Oldest started ${daysSince(stalledApps[0]?.added_at)} days ago`,
        action: 'Send follow-up emails in Populi → Admissions',
        count: stalledApps.length,
        columns: ['Applicant', 'Email', 'Days Since Started'],
        rows: stalledApps.map(a => [
          `${a.first_name} ${a.last_name}`,
          a.email || '—',
          `${daysSince(a.added_at)} days`,
        ]),
      });
    }

    // 4. Submitted apps with no staff follow-up in 2+ days (Step 2 of workflow)
    const needsFollowUp = (appsData.data || []).filter(a => {
      if (a.status !== 'submitted') return false;
      return daysSince(a.submitted_at) >= 2 && !a.staff_activity_at;
    }).sort((a, b) => new Date(a.submitted_at) - new Date(b.submitted_at));
    if (needsFollowUp.length > 0) {
      alerts.push({
        level: 'high', icon: '📞',
        title: `${needsFollowUp.length} submitted application${needsFollowUp.length > 1 ? 's' : ''} with no follow-up yet`,
        detail: `Your process requires contact within 1–2 business days of submission`,
        action: 'Contact in Populi → Admissions',
        count: needsFollowUp.length,
        columns: ['Applicant', 'Email', 'Phone', 'Submitted', 'Days Waiting'],
        rows: needsFollowUp.map(a => [
          `${a.first_name} ${a.last_name}`,
          a.email || '—',
          a.phone || '—',
          a.submitted_at ? new Date(a.submitted_at).toLocaleDateString() : '—',
          `${daysSince(a.submitted_at)} days`,
        ]),
      });
    }

    // 5. Applications submitted awaiting decision
    const awaitingDecision = (appsData.data || [])
      .filter(a => a.status === 'submitted')
      .sort((a, b) => new Date(a.submitted_at) - new Date(b.submitted_at));
    if (awaitingDecision.length > 0) {
      const longWait = awaitingDecision.filter(a => daysSince(a.submitted_at) >= 7).length;
      alerts.push({
        level: 'medium', icon: '🕐',
        title: `${awaitingDecision.length} submitted applications awaiting your decision`,
        detail: `${longWait} have been waiting 7+ days`,
        action: 'Review in Populi → Admissions',
        count: awaitingDecision.length,
        columns: ['Applicant', 'Email', 'Submitted', 'Days Waiting'],
        rows: awaitingDecision.map(a => [
          `${a.first_name} ${a.last_name}`,
          a.email || '—',
          a.submitted_at ? new Date(a.submitted_at).toLocaleDateString() : '—',
          `${daysSince(a.submitted_at)} days`,
        ]),
      });
    }

    // 6. Accepted leads not yet enrolled (updated within last 90 days)
    const acceptedNotEnrolled = (leadsData.data || []).filter(l => {
      if (l.status !== 'accepted') return false;
      return daysSince(l.updated_at) < 90;
    });
    if (acceptedNotEnrolled.length > 0) {
      alerts.push({
        level: 'medium', icon: '🎓',
        title: `${acceptedNotEnrolled.length} accepted student${acceptedNotEnrolled.length > 1 ? 's' : ''} not yet enrolled`,
        detail: 'Accepted but enrollment not confirmed — reach out before they go cold',
        action: 'Contact in Populi → Leads',
        count: acceptedNotEnrolled.length,
        columns: ['Student', 'Program', 'Days Since Accepted'],
        rows: acceptedNotEnrolled.map(l => [
          `${l.report_data.person_first_name} ${l.report_data.person_last_name}`,
          l.report_data.program_name || '—',
          `${daysSince(l.updated_at)} days`,
        ]),
      });
    }

    // ── Campus snapshot ──────────────────────────────────────────────────────
    const currByCampus = groupByCampus(currentEnrollments);
    const prevByCampus = groupByCampus(prevEnrollments);

    const totalEnrolled = [...new Set(currentEnrollments.map(e => e.report_data?.student_person_id))].length;
    const totalPrev = [...new Set(prevEnrollments.map(e => e.report_data?.student_person_id))].length;

    const campuses = CAMPUSES.map((campus) => {
      const curr = currByCampus[campus.id];
      const prev = prevByCampus[campus.id] || { students: new Set(), enrollments: [] };
      const enrolled = curr.students.size;
      let retention = null;
      if (prev.students.size > 0) {
        const retained = [...prev.students].filter(id => curr.students.has(id)).length;
        retention = Math.round((retained / prev.students.size) * 100);
      }
      const grades = calcGrades(curr.enrollments);
      return {
        id: campus.id,
        label: campus.label,
        enrolled,
        prevEnrolled: prev.students.size,
        retention,
        grades,
        courseCount: new Set(curr.enrollments.map(e => e.report_data?.course_offering_id)).size,
      };
    });

    // ── Workflow pipeline steps ───────────────────────────────────────────────
    const leads = leadsData.data || [];
    const apps = appsData.data || [];

    const submittedApps = apps.filter(a => a.status === 'submitted');
    const noFollowUp = submittedApps.filter(a =>
      Math.floor((now - new Date(a.submitted_at)) / 86400000) >= 2 && !a.staff_activity_at
    );

    const step1Leads = leads.filter(l => l.status === 'application_started')
      .sort((a, b) => new Date(b.added_at) - new Date(a.added_at));
    const step1Apps = apps.filter(a => a.status === 'in_progress')
      .sort((a, b) => new Date(b.added_at) - new Date(a.added_at));
    const step3Apps = apps.filter(a => a.status === 'accepted');
    const step8Leads = leads.filter(l => l.status === 'enrolled');

    const workflowSteps = [
      {
        step: 1,
        label: 'Interest & Application',
        sublabel: 'App started or inquiry received',
        count: step1Leads.length + step1Apps.length,
        populi: 'Admissions → Leads / Applications',
        tracked: true,
        columns: ['Name', 'Email', 'Phone', 'Source', 'Days Since Started'],
        rows: [
          ...step1Leads.map(l => ({ date: l.added_at, cells: [
            `${l.report_data.person_first_name} ${l.report_data.person_last_name}`,
            '—', '—',
            l.report_data.lead_source_name || 'Unknown',
            `${daysSince(l.added_at)} days`,
          ]})),
          ...step1Apps.map(a => ({ date: a.added_at, cells: [
            `${a.first_name} ${a.last_name}`,
            a.email || '—',
            a.phone || '—',
            '—',
            `${daysSince(a.added_at)} days`,
          ]})),
        ].sort((a, b) => new Date(b.date) - new Date(a.date)).map(r => r.cells),
      },
      {
        step: 2,
        label: 'Initial Follow-Up',
        sublabel: 'Contact within 1–2 business days',
        count: submittedApps.length,
        flag: noFollowUp.length > 0 ? `${noFollowUp.length} not yet contacted` : null,
        populi: 'Admissions → Applications',
        tracked: true,
        columns: ['Name', 'Email', 'Phone', 'Submitted', 'Days Waiting', 'Follow-Up'],
        rows: submittedApps.map(a => [
          `${a.first_name} ${a.last_name}`,
          a.email || '—',
          a.phone || '—',
          a.submitted_at ? new Date(a.submitted_at).toLocaleDateString() : '—',
          `${daysSince(a.submitted_at)} days`,
          a.staff_activity_at ? '✓ Contacted' : '⚠ Not yet contacted',
        ]),
      },
      {
        step: 3,
        label: 'Registration Meeting',
        sublabel: 'Info collected, program confirmed',
        count: step3Apps.length,
        populi: 'Admissions → Applications',
        tracked: true,
        columns: ['Name', 'Email', 'Phone', 'Program', 'Accepted On'],
        rows: step3Apps.map(a => [
          `${a.first_name} ${a.last_name}`,
          a.email || '—',
          a.phone || '—',
          '—',
          a.decision_on ? new Date(a.decision_on).toLocaleDateString() : '—',
        ]),
        // Student roster flows into steps 4-7
        students: step3Apps.map(a => ({
          id: String(a.id),
          name: `${a.first_name} ${a.last_name}`,
          email: a.email || '—',
          phone: a.phone || '—',
        })),
      },
      {
        step: 4,
        label: 'Financial Setup',
        sublabel: 'Payment plan established',
        count: null,
        populi: 'Student → Financial tab',
        tracked: false,
        note: 'Tracked manually in Populi',
      },
      {
        step: 5,
        label: 'Populi Account Setup',
        sublabel: 'Profile created, student role assigned',
        count: null,
        populi: 'Admissions → Applications → Add Person',
        tracked: false,
        note: 'Completed during Registration Meeting',
      },
      {
        step: 6,
        label: 'Tuition Invoice & Payment Plan',
        sublabel: 'Invoice created in Populi',
        count: null,
        populi: 'Student → Financial → By Term',
        tracked: false,
        note: 'Tracked manually in Populi',
      },
      {
        step: 7,
        label: 'Final Documentation',
        sublabel: 'Agreements signed, docs complete',
        count: null,
        populi: 'Student Registration / Info Sheet',
        tracked: false,
        note: 'Completed before class access is granted',
      },
      {
        step: 8,
        label: 'Enrolled & Onboarded',
        sublabel: 'Active student, Populi access granted',
        count: step8Leads.length,
        populi: 'Academics → Enrollments',
        tracked: true,
        columns: ['Student', 'Program', 'Term', 'Counselor'],
        rows: step8Leads.map(l => [
          `${l.report_data.person_first_name} ${l.report_data.person_last_name}`,
          l.report_data.program_name || '—',
          l.report_data.academic_term_display_name || '—',
          l.report_data.counselor_name || '—',
        ]),
      },
    ];

    res.status(200).json({
      currentTerm: { id: currentTerm.id, name: currentTerm.display_name },
      prevTerm: prevTerm ? { id: prevTerm.id, name: prevTerm.display_name } : null,
      alerts,
      snapshot: {
        enrolled: totalEnrolled,
        prevEnrolled: totalPrev,
        retentionPct: totalPrev > 0
          ? Math.round(
              [...new Set(prevEnrollments.map(e => e.report_data?.student_person_id))]
                .filter(id => new Set(currentEnrollments.map(e => e.report_data?.student_person_id)).has(id)).length
              / totalPrev * 100
            )
          : null,
        activeCampuses: campuses.filter(c => c.enrolled > 0).length,
      },
      campuses,
      workflowSteps,
      updatedAt: new Date().toISOString(),
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
}