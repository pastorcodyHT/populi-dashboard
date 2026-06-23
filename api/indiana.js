const BASE_URL = process.env.POPULI_BASE_URL?.replace(/\/$/, '');
const API_KEY = process.env.POPULI_API_KEY;
const INDIANA_ID = 7137;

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

    // Filter to Indiana only
    const currInd = currentEnrollments.filter(e => e.report_data?.course_campus_id === INDIANA_ID);
    const prevInd = prevEnrollments.filter(e => e.report_data?.course_campus_id === INDIANA_ID);

    const currStudents = new Set(currInd.map(e => e.report_data?.student_person_id));
    const prevStudents = new Set(prevInd.map(e => e.report_data?.student_person_id));

    const retained = [...prevStudents].filter(id => currStudents.has(id)).length;
    const retention = prevStudents.size > 0 ? Math.round(retained / prevStudents.size * 100) : null;
    const grades = calcGrades(currInd);
    const courseCount = new Set(currInd.map(e => e.report_data?.course_offering_id)).size;

    // ── Alerts ──────────────────────────────────────────────────────────────
    const now = new Date();
    const daysSince = date => date ? Math.floor((now - new Date(date)) / 86400000) : null;
    const alerts = [];

    // Missing grades from previous term — Indiana only
    const missingGrades = prevInd.filter(e => {
      const r = e.report_data;
      return r.course_student_status === 'ENROLLED' && (r.grade === null || r.grade === '');
    });
    if (missingGrades.length) {
      const courses = [...new Set(missingGrades.map(e => e.report_data.full_course_offering_name))];
      alerts.push({
        level: 'high', icon: '📋',
        title: `${missingGrades.length} Indiana students missing grades from ${prevTerm?.display_name}`,
        detail: `Courses: ${courses.slice(0, 3).join(', ')}${courses.length > 3 ? ` +${courses.length - 3} more` : ''}`,
        action: 'Review in Populi → Academics',
        count: missingGrades.length,
        columns: ['Student', 'Course'],
        rows: missingGrades.map(e => [e.report_data.student_name, e.report_data.full_course_offering_name]),
      });
    }

    // At-risk students — Indiana only (grade < 70%)
    const atRisk = currInd.filter(e => {
      const g = parseFloat(e.report_data?.grade);
      return !isNaN(g) && g < 70 && e.report_data?.course_student_status === 'ENROLLED';
    });
    if (atRisk.length) {
      const names = [...new Set(atRisk.map(e => e.report_data?.student_name))];
      alerts.push({
        level: 'high', icon: '⚠️',
        title: `${names.length} Indiana student${names.length > 1 ? 's' : ''} at risk — grade below 70%`,
        detail: names.slice(0, 4).join(', ') + (names.length > 4 ? ` +${names.length - 4} more` : ''),
        action: 'Follow up with students',
        count: names.length,
        columns: ['Student', 'Course', 'Grade'],
        rows: atRisk.map(e => [
          e.report_data.student_name,
          e.report_data.full_course_offering_name,
          `${parseFloat(e.report_data.grade).toFixed(1)}%`,
        ]),
      });
    }

    // ── Workflow pipeline (same as main, school-wide) ────────────────────────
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
        step: 1, label: 'Interest & Application', sublabel: 'App started or inquiry received',
        count: step1Leads.length + step1Apps.length, populi: 'Admissions → Leads / Applications', tracked: true,
        columns: ['Name', 'Email', 'Phone', 'Source', 'Days Since Started'],
        rows: [
          ...step1Leads.map(l => ({ date: l.added_at, cells: [`${l.report_data.person_first_name} ${l.report_data.person_last_name}`, '—', '—', l.report_data.lead_source_name || 'Unknown', `${daysSince(l.added_at)} days`] })),
          ...step1Apps.map(a => ({ date: a.added_at, cells: [`${a.first_name} ${a.last_name}`, a.email || '—', a.phone || '—', '—', `${daysSince(a.added_at)} days`] })),
        ].sort((a, b) => new Date(b.date) - new Date(a.date)).map(r => r.cells),
      },
      {
        step: 2, label: 'Initial Follow-Up', sublabel: 'Contact within 1–2 business days',
        count: submittedApps.length, flag: noFollowUp.length > 0 ? `${noFollowUp.length} not yet contacted` : null,
        populi: 'Admissions → Applications', tracked: true,
        columns: ['Name', 'Email', 'Phone', 'Submitted', 'Days Waiting', 'Follow-Up'],
        rows: submittedApps.map(a => [`${a.first_name} ${a.last_name}`, a.email || '—', a.phone || '—', a.submitted_at ? new Date(a.submitted_at).toLocaleDateString() : '—', `${daysSince(a.submitted_at)} days`, a.staff_activity_at ? '✓ Contacted' : '⚠ Not yet contacted']),
      },
      {
        step: 3, label: 'Registration Meeting', sublabel: 'Info collected, program confirmed',
        count: step3Apps.length, populi: 'Admissions → Applications', tracked: true,
        columns: ['Name', 'Email', 'Phone', 'Program', 'Accepted On'],
        rows: step3Apps.map(a => [`${a.first_name} ${a.last_name}`, a.email || '—', a.phone || '—', '—', a.decision_on ? new Date(a.decision_on).toLocaleDateString() : '—']),
        students: step3Apps.map(a => ({ id: String(a.id), name: `${a.first_name} ${a.last_name}`, email: a.email || '—', phone: a.phone || '—' })),
      },
      { step: 4, label: 'Financial Setup', sublabel: 'Payment plan established', count: null, populi: 'Student → Financial tab', tracked: false, note: 'Tracked manually in Populi' },
      { step: 5, label: 'Populi Account Setup', sublabel: 'Profile created, student role assigned', count: null, populi: 'Admissions → Applications → Add Person', tracked: false, note: 'Completed during Registration Meeting' },
      { step: 6, label: 'Tuition Invoice & Payment Plan', sublabel: 'Invoice created in Populi', count: null, populi: 'Student → Financial → By Term', tracked: false, note: 'Tracked manually in Populi' },
      { step: 7, label: 'Final Documentation', sublabel: 'Agreements signed, docs complete', count: null, populi: 'Student Registration / Info Sheet', tracked: false, note: 'Completed before class access is granted' },
      {
        step: 8, label: 'Enrolled & Onboarded', sublabel: 'Active student, Populi access granted',
        count: step8Leads.length, populi: 'Academics → Enrollments', tracked: true,
        columns: ['Student', 'Program', 'Term', 'Counselor'],
        rows: step8Leads.map(l => [`${l.report_data.person_first_name} ${l.report_data.person_last_name}`, l.report_data.program_name || '—', l.report_data.academic_term_display_name || '—', l.report_data.counselor_name || '—']),
      },
    ];

    // ── Student roster ───────────────────────────────────────────────────────
    const studentMap = {};
    for (const e of currInd) {
      const id = e.report_data?.student_person_id;
      const name = e.report_data?.student_name;
      if (!id || !name) continue;
      if (!studentMap[id]) studentMap[id] = { name, courses: [], avgGrade: null, grades: [] };
      studentMap[id].courses.push(e.report_data.full_course_offering_name);
      const g = parseFloat(e.report_data?.grade);
      if (!isNaN(g)) studentMap[id].grades.push(g);
    }
    const students = Object.values(studentMap).map(s => ({
      name: s.name,
      courses: s.courses.length,
      avgGrade: s.grades.length ? Math.round(s.grades.reduce((a, b) => a + b, 0) / s.grades.length * 10) / 10 : null,
    })).sort((a, b) => a.name.localeCompare(b.name));

    res.status(200).json({
      currentTerm: { id: currentTerm.id, name: currentTerm.display_name },
      prevTerm: prevTerm ? { id: prevTerm.id, name: prevTerm.display_name } : null,
      campus: {
        id: INDIANA_ID,
        label: 'Indiana Campus',
        enrolled: currStudents.size,
        prevEnrolled: prevStudents.size,
        retention,
        grades,
        courseCount,
      },
      alerts,
      workflowSteps,
      students,
      updatedAt: new Date().toISOString(),
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
}
