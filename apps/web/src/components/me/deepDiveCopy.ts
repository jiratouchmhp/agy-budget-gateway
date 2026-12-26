import type { PortalLocale } from '../../i18n/portalCopy';

export interface PortalDeepDiveCopy {
  period: {
    thisMonth: string;
    last7d: string;
    last14d: string;
    last30d: string;
    pickerAria: string;
  };
  runningTotal: {
    title: string;
    info: string;
    chartLabel: string;
    spentSoFar: string;
    periodTotal: string;
    monthEndForecast: string;
    cheaperAt: string;
    monthlyCap: string;
    noCap: string;
    colDay: string;
    colDaily: string;
    colCumulative: string;
    emptyTitle: string;
    emptyDetail: string;
    findingOverCap: string;
    findingOverDowngrade: string;
    findingOnTrack: string;
    findingUncapped: string;
    findingPeriodTotal: string;
  };
  efficiency: {
    title: string;
    info: string;
    cacheHeading: string;
    cacheChartLabel: string;
    personalSeries: string;
    teamAverage: string;
    vsTeam: string;
    colDay: string;
    colCacheRate: string;
    colRequests: string;
    cacheEmptyTitle: string;
    cacheEmptyDetail: string;
    attributionHeading: string;
    tabRepos: string;
    tabWorkflows: string;
    toggleAria: string;
    reposBarLabel: string;
    workflowsBarLabel: string;
    reposEmptyTitle: string;
    reposEmptyDetail: string;
    workflowsEmptyTitle: string;
    workflowsEmptyDetail: string;
    findingAboveTeam: string;
    findingBelowTeam: string;
    findingNoTeam: string;
    workflows: {
      interactive_ide: string;
      ci_agent: string;
      background_subagent: string;
      api: string;
      other: string;
    };
  };
  requests: {
    searchPlaceholder: string;
    searchAria: string;
    modelFilterAria: string;
    allModels: string;
    outcomeFilterAria: string;
    outcomeAll: string;
    outcomeAnswered: string;
    outcomeDowngraded: string;
    outcomeStopped: string;
    showingOf: string;
    resetFilters: string;
    filteredEmptyTitle: string;
    filteredEmptyDetail: string;
    inspectRowAria: string;
    drawerTitle: string;
    drawerSubtitle: string;
    metricCost: string;
    metricLatency: string;
    metricSpeed: string;
    tokensHeading: string;
    cacheRateLabel: string;
    requestedLabel: string;
    servedLabel: string;
    downgradedNote: string;
    surfaceLabel: string;
    resultLabel: string;
    totalTokensLabel: string;
    httpStatusLabel: string;
    safetyVerdictLabel: string;
    safetyVerdicts: {
      PASS: string;
      MASKED: string;
      BLOCKED: string;
    };
    errorCodeLabel: string;
    requestIdLabel: string;
    traceIdLabel: string;
    tokPerSecUnit: string;
    noTokensRecorded: string;
  };
  telemetry: {
    label: string;
    active: string;
    gatewayOnly: string;
    gatewayOnlyHint: string;
    lastSignal: string;
  };
}

const EN_DEEP_DIVE: PortalDeepDiveCopy = {
  period: {
    thisMonth: 'This month',
    last7d: 'Last 7 days',
    last14d: 'Last 14 days',
    last30d: 'Last 30 days',
    pickerAria: 'Select usage period',
  },
  runningTotal: {
    title: 'Cumulative spend and cap pace',
    info: 'Tracks cumulative daily spend across the selected period against your fallback threshold and monthly limit.',
    chartLabel: 'Personal cumulative spend against monthly limit',
    spentSoFar: 'Spent so far',
    periodTotal: 'Period total',
    monthEndForecast: 'Month-end pace',
    cheaperAt: 'Fallback threshold ({pct}%)',
    monthlyCap: 'Monthly limit',
    noCap: 'Uncapped',
    colDay: 'Day',
    colDaily: 'Daily spend',
    colCumulative: 'Cumulative',
    emptyTitle: 'No cumulative spend in this period',
    emptyDetail: 'Your running spend line and cap pace appear once requests are recorded in this window.',
    findingOverCap: 'On pace for **{end}** by month-end — above your **{cap}** monthly limit.',
    findingOverDowngrade: 'On pace for **{end}** by month-end — above the **{downgrade}** fallback threshold.',
    findingOnTrack: 'Spent **{spent}** of **{cap}** so far; on pace for **{end}** by month-end.',
    findingUncapped: 'Spent **{spent}** so far this month; on pace for **{end}** by month-end.',
    findingPeriodTotal: 'Cumulative spend of **{spent}** across **{period}**.',
  },
  efficiency: {
    title: 'Cache efficiency and work attribution',
    info: 'Tracks your daily prompt cache hit rate against your team average, alongside spend by repository and workflow.',
    cacheHeading: 'Daily cache hit rate',
    cacheChartLabel: 'Personal daily cache hit rate compared with team average',
    personalSeries: 'Your cache hit rate',
    teamAverage: 'Team avg {pct}',
    vsTeam: '{delta} vs team',
    colDay: 'Day',
    colCacheRate: 'Cache hit rate',
    colRequests: 'Requests',
    cacheEmptyTitle: 'No cache history in this period',
    cacheEmptyDetail: 'Daily prompt cache hit rates appear once model requests run during this window.',
    attributionHeading: 'Repositories and workflows',
    tabRepos: 'Repos',
    tabWorkflows: 'Workflows',
    toggleAria: 'Switch between repositories and workflows',
    reposBarLabel: 'Spend by repository',
    workflowsBarLabel: 'Spend by workflow',
    reposEmptyTitle: 'No repository attribution yet',
    reposEmptyDetail: 'Repository spend appears when your editor or CLI reports workspace metadata.',
    workflowsEmptyTitle: 'No workflow attribution yet',
    workflowsEmptyDetail: 'Workflow attribution separates interactive editor, CI agent, and background agent calls.',
    findingAboveTeam: 'Your cache hit rate (**{personal}**) is ahead of the team average (**{team}**).',
    findingBelowTeam: 'Your cache hit rate (**{personal}**) is below the team average (**{team}**).',
    findingNoTeam: 'Average cache hit rate is **{personal}** across this period.',
    workflows: {
      interactive_ide: 'Interactive editor',
      ci_agent: 'CI agent',
      background_subagent: 'Background agent',
      api: 'API',
      other: 'Other',
    },
  },
  requests: {
    searchPlaceholder: 'Search model, app, or request ID…',
    searchAria: 'Search recent requests',
    modelFilterAria: 'Filter by model',
    allModels: 'All models',
    outcomeFilterAria: 'Filter by outcome',
    outcomeAll: 'All',
    outcomeAnswered: 'Completed',
    outcomeDowngraded: 'Fallback',
    outcomeStopped: 'Blocked',
    showingOf: 'Showing {shown} of {total}',
    resetFilters: 'Reset',
    filteredEmptyTitle: 'No matching requests',
    filteredEmptyDetail: 'Try clearing the search or choosing another model or outcome filter.',
    inspectRowAria: 'Inspect request details',
    drawerTitle: 'Request details',
    drawerSubtitle: 'Token, cost, and latency breakdown for this request.',
    metricCost: 'Cost',
    metricLatency: 'Latency',
    metricSpeed: 'Output speed',
    tokensHeading: 'Token breakdown',
    cacheRateLabel: 'Cache hit rate',
    requestedLabel: 'Requested model',
    servedLabel: 'Served model',
    downgradedNote: 'Routed to a fallback model after reaching a budget threshold.',
    surfaceLabel: 'Client app',
    resultLabel: 'Outcome',
    totalTokensLabel: 'Total tokens',
    httpStatusLabel: 'HTTP status',
    safetyVerdictLabel: 'Safety check',
    safetyVerdicts: {
      PASS: 'Passed',
      MASKED: 'Sensitive data masked',
      BLOCKED: 'Blocked',
    },
    errorCodeLabel: 'Error code',
    requestIdLabel: 'Request ID',
    traceIdLabel: 'Trace ID',
    tokPerSecUnit: 'tok/s',
    noTokensRecorded: 'No token usage recorded for this request.',
  },
  telemetry: {
    label: 'Client telemetry',
    active: 'Active',
    gatewayOnly: 'Gateway telemetry only',
    gatewayOnlyHint: 'Editor and CLI tool metrics not detected. Run agy-connect doctor to troubleshoot.',
    lastSignal: 'Last signal {ago}',
  },
};

const TH_DEEP_DIVE: PortalDeepDiveCopy = {
  period: {
    thisMonth: 'เดือนนี้',
    last7d: '7 วันล่าสุด',
    last14d: '14 วันล่าสุด',
    last30d: '30 วันล่าสุด',
    pickerAria: 'เลือกช่วงเวลาการใช้งาน',
  },
  runningTotal: {
    title: 'ค่าใช้จ่ายสะสมและแนวโน้มเทียบวงเงิน',
    info: 'รวมค่าใช้จ่ายรายวันของคุณในช่วงเวลาที่เลือก เทียบกับเกณฑ์สลับโมเดลสำรองและวงเงินรายเดือน',
    chartLabel: 'ค่าใช้จ่ายสะสมรายวันเทียบกับวงเงินรายเดือน',
    spentSoFar: 'ใช้ไปแล้ว',
    periodTotal: 'รวมช่วงเวลานี้',
    monthEndForecast: 'คาดการณ์สิ้นเดือน',
    cheaperAt: 'เกณฑ์สลับโมเดลสำรอง ({pct}%)',
    monthlyCap: 'วงเงินรายเดือน',
    noCap: 'ไม่จำกัดวงเงิน',
    colDay: 'วัน',
    colDaily: 'รายวัน',
    colCumulative: 'สะสม',
    emptyTitle: 'ยังไม่มีค่าใช้จ่ายสะสมในช่วงเวลานี้',
    emptyDetail: 'กราฟยอดใช้จ่ายสะสมและแนวโน้มเทียบวงเงินจะปรากฏเมื่อมีคำขอใช้งานในช่วงเวลานี้',
    findingOverCap: 'แนวโน้มสิ้นเดือน **{end}** — เกินวงเงินรายเดือน **{cap}** ของคุณ',
    findingOverDowngrade: 'แนวโน้มสิ้นเดือน **{end}** — เกินเกณฑ์สลับโมเดลสำรอง **{downgrade}**',
    findingOnTrack: 'ใช้ไปแล้ว **{spent}** จาก **{cap}** แนวโน้มสิ้นเดือนอยู่ที่ **{end}**',
    findingUncapped: 'ใช้ไปแล้ว **{spent}** ในเดือนนี้ แนวโน้มสิ้นเดือนอยู่ที่ **{end}**',
    findingPeriodTotal: 'ค่าใช้จ่ายสะสม **{spent}** ในช่วง **{period}**',
  },
  efficiency: {
    title: 'ประสิทธิภาพแคชและแหล่งที่มาของงาน',
    info: 'ติดตามอัตราใช้แคชพรอมต์รายวันเทียบกับค่าเฉลี่ยของทีม พร้อมสัดส่วนค่าใช้จ่ายตามรีโพซิทอรีและเวิร์กโฟลว์',
    cacheHeading: 'อัตราใช้แคชรายวัน',
    cacheChartLabel: 'อัตราใช้แคชรายวันของคุณเทียบกับค่าเฉลี่ยทีม',
    personalSeries: 'อัตราใช้แคชของคุณ',
    teamAverage: 'ค่าเฉลี่ยทีม {pct}',
    vsTeam: '{delta} เทียบกับทีม',
    colDay: 'วัน',
    colCacheRate: 'อัตราใช้แคช',
    colRequests: 'คำขอ',
    cacheEmptyTitle: 'ยังไม่มีประวัติแคชในช่วงเวลานี้',
    cacheEmptyDetail: 'อัตราใช้แคชรายวันจะปรากฏเมื่อมีการเรียกใช้โมเดลในช่วงเวลาที่เลือก',
    attributionHeading: 'รีโพซิทอรีและเวิร์กโฟลว์',
    tabRepos: 'คลังโค้ด',
    tabWorkflows: 'เวิร์กโฟลว์',
    toggleAria: 'สลับดูตามรีโพซิทอรีหรือเวิร์กโฟลว์',
    reposBarLabel: 'ค่าใช้จ่ายตามรีโพซิทอรี',
    workflowsBarLabel: 'ค่าใช้จ่ายตามเวิร์กโฟลว์',
    reposEmptyTitle: 'ยังไม่มีข้อมูลแยกตามรีโพซิทอรี',
    reposEmptyDetail: 'ค่าใช้จ่ายตามรีโพซิทอรีจะปรากฏเมื่อโปรแกรมแก้ไขโค้ดหรือ CLI ส่งข้อมูลโปรเจกต์กลับมา',
    workflowsEmptyTitle: 'ยังไม่มีข้อมูลแยกตามเวิร์กโฟลว์',
    workflowsEmptyDetail: 'การแยกตามเวิร์กโฟลว์ช่วยดูสัดส่วนระหว่างการใช้งานในโปรแกรมแก้ไขโค้ด เอเจนต์ CI และเอเจนต์เบื้องหลัง',
    findingAboveTeam: 'อัตราใช้แคชของคุณ (**{personal}**) สูงกว่าค่าเฉลี่ยทีม (**{team}**)',
    findingBelowTeam: 'อัตราใช้แคชของคุณ (**{personal}**) ต่ำกว่าค่าเฉลี่ยทีม (**{team}**)',
    findingNoTeam: 'อัตราใช้แคชเฉลี่ยของคุณอยู่ที่ **{personal}** ในช่วงเวลานี้',
    workflows: {
      interactive_ide: 'โปรแกรมแก้ไขโค้ด',
      ci_agent: 'เอเจนต์ CI',
      background_subagent: 'เอเจนต์เบื้องหลัง',
      api: 'API',
      other: 'อื่นๆ',
    },
  },
  requests: {
    searchPlaceholder: 'ค้นหาโมเดล แอป หรือรหัสคำขอ…',
    searchAria: 'ค้นหาคำขอล่าสุด',
    modelFilterAria: 'กรองตามโมเดล',
    allModels: 'ทุกโมเดล',
    outcomeFilterAria: 'กรองตามผลลัพธ์',
    outcomeAll: 'ทั้งหมด',
    outcomeAnswered: 'สำเร็จ',
    outcomeDowngraded: 'โมเดลสำรอง',
    outcomeStopped: 'ถูกระงับ',
    showingOf: 'แสดง {shown} จาก {total}',
    resetFilters: 'ล้างตัวกรอง',
    filteredEmptyTitle: 'ไม่พบคำขอที่ตรงกับเงื่อนไข',
    filteredEmptyDetail: 'ลองล้างคำค้นหาหรือเปลี่ยนตัวกรองโมเดลและผลลัพธ์',
    inspectRowAria: 'ดูรายละเอียดคำขอ',
    drawerTitle: 'รายละเอียดคำขอ',
    drawerSubtitle: 'รายละเอียดโทเค็น ค่าใช้จ่าย และเวลาตอบกลับของคำขอนี้',
    metricCost: 'ค่าใช้จ่าย',
    metricLatency: 'เวลาตอบกลับ',
    metricSpeed: 'อัตราเอาต์พุต',
    tokensHeading: 'สัดส่วนโทเค็น',
    cacheRateLabel: 'อัตราใช้แคช',
    requestedLabel: 'โมเดลที่ร้องขอ',
    servedLabel: 'โมเดลที่ให้บริการ',
    downgradedNote: 'ระบบสลับเป็นโมเดลสำรองเนื่องจากใช้งานถึงเกณฑ์วงเงิน',
    surfaceLabel: 'แอปที่ใช้งาน',
    resultLabel: 'ผลลัพธ์',
    totalTokensLabel: 'โทเค็นทั้งหมด',
    httpStatusLabel: 'สถานะ HTTP',
    safetyVerdictLabel: 'การตรวจสอบความปลอดภัย',
    safetyVerdicts: {
      PASS: 'ผ่านการตรวจสอบ',
      MASKED: 'ปกปิดข้อมูลอ่อนไหวแล้ว',
      BLOCKED: 'ถูกบล็อก',
    },
    errorCodeLabel: 'รหัสข้อผิดพลาด',
    requestIdLabel: 'รหัสคำขอ',
    traceIdLabel: 'รหัสติดตาม',
    tokPerSecUnit: 'โทเค็น/วินาที',
    noTokensRecorded: 'ไม่มีข้อมูลโทเค็นที่บันทึกไว้สำหรับคำขอนี้',
  },
  telemetry: {
    label: 'ข้อมูลจากไคลเอนต์',
    active: 'ทำงานอยู่',
    gatewayOnly: 'เฉพาะข้อมูลเกตเวย์',
    gatewayOnlyHint: 'ไม่พบข้อมูลจากโปรแกรมแก้ไขโค้ดหรือ CLI รัน agy-connect doctor เพื่อตรวจสอบ',
    lastSignal: 'ส่งล่าสุด {ago}',
  },
};

export function getPortalDeepDiveCopy(locale: PortalLocale): PortalDeepDiveCopy {
  return locale === 'th' ? TH_DEEP_DIVE : EN_DEEP_DIVE;
}

export function formatPortalWorkflowLabel(raw: string | null | undefined, locale: PortalLocale): string {
  const wf = getPortalDeepDiveCopy(locale).efficiency.workflows;
  const value = (raw ?? '').trim().toLowerCase();
  if (value === 'interactive_ide') return wf.interactive_ide;
  if (value === 'ci_agent') return wf.ci_agent;
  if (value === 'background_subagent') return wf.background_subagent;
  if (value === 'api') return wf.api;
  return raw ? raw.replace(/[_-]+/g, ' ') : wf.other;
}
