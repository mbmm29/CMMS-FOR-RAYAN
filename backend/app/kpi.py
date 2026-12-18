"""Approved CMMS KPI equations.

Availability = Daily operating time ÷ Expected work time × 100
  Daily operating time = max(Work day hours − that day's downtime, 0)
  Expected = calendar days in the period × Work day hours (16 or 24).
  Work day is one shared operating day for the whole scope — never multiplied
  by plant count or equipment count. Days without an explicit record follow
  today's 16/24 choice.

MTTR = Total repair/downtime hours ÷ Number of repair incidents
  Scoped by the KPI filter: plant, line, or single equipment.

MTBF % = Operating hours ÷ (Operating hours + repair/downtime hours) × 100
  Same filter scope (plant / line / equipment). Hours form kept as mtbf_h.

Other metrics follow the approved SMRP-adapted definitions using PM plans,
work orders, daily reports, machine records, and component history.
"""
import math
from datetime import date, datetime, timedelta, timezone

from sqlalchemy.orm import Session

from .models import (
    AnnualPMDayTask, AnnualPMPlan, Component, DailyReport, DailyReportItem, Equipment, KpiTarget, KpiWorkDay,
    MachineRecord, Plant, PlantLine, PMPlan, PreventiveDispatch, WorkOrder, WorkOrderAssignment, WorkShiftTime,
)

FAILURE_TYPES = {'Corrective', 'Emergency'}
CLOSED = {'Closed', 'Completed'}
HOUR_TYPES = ('Preventive', 'Corrective', 'Routine', 'Inspection', 'Emergency', 'Lubrication')
RECEIVED_REPORTS = {'Submitted', 'Approved', 'Returned'}
REPORT_SHIFT_HOURS = 8
DEFAULT_WORK_DAY_HOURS = 24
WORK_DAY_LOCK_HOUR = 8  # Baghdad local time
HIGHER_IS_BETTER = {
    'availability', 'mtbf', 'pm_compliance', 'planned_pm', 'preventive_pct',
    'wo_schedule', 'wo_completion', 'utilization', 'reliability',
}


def plant_clock():
    """Mill local time in Asia/Baghdad (UTC+3)."""
    return datetime.now(timezone(timedelta(hours=3))).replace(tzinfo=None)


def work_day_is_editable(now: datetime | None = None) -> bool:
    """Engineers may change today's work-day hours only before 08:00."""
    clock = now or plant_clock()
    return clock.hour < WORK_DAY_LOCK_HOUR


def load_work_day_hours(db: Session, start: date, end: date) -> dict[date, int]:
    rows = db.query(KpiWorkDay).filter(
        KpiWorkDay.work_date >= start,
        KpiWorkDay.work_date <= end,
    ).all()
    return {
        row.work_date: (16 if int(row.hours_per_day) == 16 else DEFAULT_WORK_DAY_HOURS)
        for row in rows
    }


def day_work_hours(hours_by_date: dict[date, int], day: date, fallback: int = DEFAULT_WORK_DAY_HOURS) -> int:
    """Hours for one calendar day; missing days follow the current work-day choice (16/24)."""
    if day in hours_by_date:
        return 16 if int(hours_by_date[day]) == 16 else DEFAULT_WORK_DAY_HOURS
    return 16 if int(fallback) == 16 else DEFAULT_WORK_DAY_HOURS


def period_work_hours(
    window_start: date,
    window_end: date,
    hours_by_date: dict[date, int],
    fallback: int = DEFAULT_WORK_DAY_HOURS,
) -> float:
    """Expected operating hours for a date range: one Work day length per calendar day.

    16 h means 16 h for the whole scope that day (all plants together), not 16 × plants.
    """
    if window_end < window_start:
        return 0.0
    total = 0.0
    cursor = window_start
    while cursor <= window_end:
        total += day_work_hours(hours_by_date, cursor, fallback)
        cursor += timedelta(days=1)
    return round(total, 2)


def tracked_work_hours(
    window_start: date,
    window_end: date,
    hours_by_date: dict[date, int],
    downtime_by_date: dict,
    fallback: int = DEFAULT_WORK_DAY_HOURS,
) -> float:
    """Sum daily operating hours after subtracting each day's downtime, floored at zero."""
    if window_end < window_start:
        return 0.0
    total = 0.0
    cursor = window_start
    while cursor <= window_end:
        downtime = downtime_by_date.get(cursor, downtime_by_date.get(cursor.isoformat(), 0.0))
        total += max(day_work_hours(hours_by_date, cursor, fallback) - max(float(downtime or 0), 0), 0)
        cursor += timedelta(days=1)
    return round(total, 2)


def expected_work_hours(
    asset_count: int,
    window_start: date,
    window_end: date,
    hours_by_date: dict[date, int],
    fallback: int = DEFAULT_WORK_DAY_HOURS,
) -> float:
    """Deprecated fleet×days form — Availability now uses period_work_hours only."""
    _ = asset_count
    return period_work_hours(window_start, window_end, hours_by_date, fallback)


def work_day_status(db: Session) -> dict:
    now = plant_clock()
    today = now.date()
    row = db.query(KpiWorkDay).filter_by(work_date=today).first()
    hours = int(row.hours_per_day) if row and int(row.hours_per_day) == 16 else DEFAULT_WORK_DAY_HOURS
    editable = work_day_is_editable(now)
    return {
        'work_date': today.isoformat(),
        'hours_per_day': hours if row else DEFAULT_WORK_DAY_HOURS,
        'recorded': bool(row),
        'editable': editable,
        'locked': not editable,
        'lock_hour': WORK_DAY_LOCK_HOUR,
        'set_by': row.set_by if row else None,
        'set_at': row.set_at.isoformat(sep=' ', timespec='minutes') if row and row.set_at else None,
        'plant_time': now.isoformat(sep=' ', timespec='minutes'),
    }


def save_work_day(db: Session, hours_per_day: int, username: str | None = None) -> dict:
    hours = 16 if int(hours_per_day) == 16 else DEFAULT_WORK_DAY_HOURS
    now = plant_clock()
    if not work_day_is_editable(now):
        raise ValueError('Work day is locked after 08:00. It opens again tomorrow before 08:00.')
    today = now.date()
    row = db.query(KpiWorkDay).filter_by(work_date=today).first()
    if row is None:
        row = KpiWorkDay(work_date=today, hours_per_day=hours, set_by=username, set_at=now)
        db.add(row)
    else:
        row.hours_per_day = hours
        row.set_by = username
        row.set_at = now
    db.flush()
    return work_day_status(db)


def _hours_between(start, end):
    if start is None or end is None:
        return 0.0
    if isinstance(start, datetime):
        delta = (end - start).total_seconds() / 3600
    else:
        delta = (end.hour + end.minute / 60) - (start.hour + start.minute / 60)
    if delta < 0:
        delta += 24
    return round(delta, 4)


def _report_hours(item):
    if item.downtime_h is not None:
        return max(float(item.downtime_h), 0)
    return _hours_between(item.maintenance_start, item.maintenance_end)


def _order_hours(order):
    if order.downtime_h is not None:
        return max(float(order.downtime_h), 0)
    if order.labor_hours is not None:
        return max(float(order.labor_hours), 0)
    return _hours_between(order.start_time, order.end_time)


def _pct(part, whole):
    if not whole:
        return None
    return round(part / whole * 100, 1)


def _per(part, whole):
    if not whole:
        return None
    return round(part / whole, 2)


def _reliability(operating_hours, mtbf):
    if operating_hours <= 0:
        return None
    if not mtbf:
        return 100.0
    return round(math.exp(-(operating_hours / mtbf)) * 100, 1)


def _in_period(value, start, end):
    if value is None:
        return False
    if isinstance(value, datetime):
        value = value.date()
    return start <= value <= end


def _report_received_on_friday(report):
    """Whether the daily report was received on Friday in Baghdad local time."""
    received_at = report.submitted_at
    if received_at is not None:
        if received_at.tzinfo is None:
            received_at = received_at.replace(tzinfo=timezone.utc)
        return received_at.astimezone(timezone(timedelta(hours=3))).weekday() == 4
    # Older reports may not have submission timestamps; use their report date.
    return bool(report.report_date and report.report_date.weekday() == 4)


def _blank_hours():
    return {name: 0.0 for name in HOUR_TYPES}


def compute_kpi(
    db: Session,
    plant_id=None,
    line_id=None,
    equipment_id=None,
    technician_id=None,
    date_from=None,
    date_to=None,
):
    all_equipment = db.query(Equipment).all()
    equipment_by_id = {row.equipment_id: row for row in all_equipment}
    plants = [row for row in db.query(Plant).all() if row.active is not False]
    plant_lines = [row for row in db.query(PlantLine).all() if row.active is not False]
    line_by_id = {row.line_id: row for row in plant_lines}
    line_by_number = {
        (row.plant_id, str(row.line_number)): row
        for row in plant_lines if row.line_number is not None
    }
    plant_name = {row.plant_id: row.name for row in plants}
    if plant_id:
        plant_ids = {item for item in (plant_id if isinstance(plant_id, (list, tuple, set)) else [plant_id]) if item}
    else:
        plant_ids = set()
    if not plant_ids:
        plant_ids = None
    single_plant = next(iter(plant_ids)) if plant_ids and len(plant_ids) == 1 else None
    equipment = list(all_equipment)
    if plant_ids:
        equipment = [row for row in equipment if row.plant_id in plant_ids]
    if line_id:
        equipment = [row for row in equipment if row.line_id == line_id]
    if equipment_id:
        equipment = [row for row in equipment if row.equipment_id == equipment_id]
    equipment_ids = {row.equipment_id for row in equipment}
    scoped = bool(plant_ids or line_id or equipment_id)

    def equipment_ok(code, manual_plant=None, manual_line=None):
        if not scoped:
            return True
        if code and code in equipment_ids:
            return True
        if manual_plant or manual_line:
            if plant_ids and manual_plant not in plant_ids:
                return False
            if line_id and manual_line != line_id:
                return False
            if equipment_id:
                return False
            return True
        return False

    reports = db.query(DailyReport).all()
    if technician_id:
        reports = [row for row in reports if row.technician_id == technician_id or technician_id in (row.team_technician_ids or '').split(',')]
    report_by_id = {row.id: row for row in reports}
    items = db.query(DailyReportItem).all() if reports else []
    items = [row for row in items if row.report_id in report_by_id]
    items_by_report = {}
    for item in items:
        items_by_report.setdefault(item.report_id, []).append(item)

    # Drafts awaiting technician acceptance have no issued number and do not
    # enter work-order KPIs. Daily-report orders are committed at creation.
    orders = db.query(WorkOrder).filter(WorkOrder.work_order_number.isnot(None)).all()
    if technician_id:
        assigned = {
            row.work_order_id
            for row in db.query(WorkOrderAssignment).filter_by(technician_id=technician_id).all()
        }
        orders = [row for row in orders if row.work_order_id in assigned or row.assigned_technician_id == technician_id]
    records = db.query(MachineRecord).all()
    if technician_id:
        records = [row for row in records if row.technician_id == technician_id or technician_id in (row.team_technician_ids or '').split(',')]
    plans = [row for row in db.query(PMPlan).all() if row.active is not False]
    components = db.query(Component).all()

    dated = []
    for report in reports:
        if report.report_date:
            dated.append(report.report_date)
    for order in orders:
        dated.append(order.planned_date or order.request_date)
    for record in records:
        if record.record_date:
            dated.append(record.record_date)
    dated = [value for value in dated if value]
    today = date.today()
    start = date_from or (min(dated) if dated else today)
    end = date_to or today
    if end < start:
        start, end = end, start
    days = max((end - start).days + 1, 1)
    previous_end = start - timedelta(days=1)
    previous_start = previous_end - timedelta(days=days - 1)
    hours_by_date = load_work_day_hours(db, previous_start, end)
    # Days without an explicit row follow today's 16/24 choice so the KPI toggle recalculates the period.
    basis_hours = day_work_hours(hours_by_date, date.today(), DEFAULT_WORK_DAY_HOURS)
    shift_time_rows = db.query(WorkShiftTime).order_by(WorkShiftTime.updated_at.desc(), WorkShiftTime.id.desc()).all()
    shift_time_by_key = {}
    for row in shift_time_rows:
        shift_time_by_key.setdefault((row.plant_id, row.shift), row)

    def report_shift_duration(report):
        raw = str(report.shift or '')
        shift = ('Morning12' if raw.startswith('Morning 12h') else
                 'Night12' if raw.startswith('Night 12h') else
                 'Morning' if raw.startswith('Morning') else
                 'Evening' if raw.startswith('Evening') else
                 'Night' if raw.startswith('Night') else None)
        if not shift:
            return float(REPORT_SHIFT_HOURS)
        defaults = {'Morning': 8.0, 'Evening': 8.0, 'Night': 8.0, 'Morning12': 12.0, 'Night12': 12.0}
        report_plant_id = report.plant_id
        if not report_plant_id and report.id in items_by_report:
            plants_for_report = {item.plant_id for item in items_by_report[report.id] if item.plant_id}
            report_plant_id = next(iter(plants_for_report)) if len(plants_for_report) == 1 else None
        if not report_plant_id or not report.report_date:
            return defaults[shift]
        row = shift_time_by_key.get((report_plant_id, shift))
        if not row:
            return defaults[shift]
        start_minutes = row.start_time.hour * 60 + row.start_time.minute
        end_minutes = row.end_time.hour * 60 + row.end_time.minute
        minutes = (end_minutes - start_minutes) % (24 * 60)
        return minutes / 60.0 if minutes else defaults[shift]
    annual_due_end = min(end, today)
    annual_occurrences_all = db.query(AnnualPMDayTask, AnnualPMPlan.plant_id).join(
        AnnualPMPlan, AnnualPMPlan.id == AnnualPMDayTask.plan_id,
    ).filter(
        AnnualPMDayTask.maintenance_type == 'Preventive',
        AnnualPMDayTask.work_date >= start,
        AnnualPMDayTask.work_date <= annual_due_end,
    ).all() if start <= annual_due_end else []
    annual_ids_all = [task.id for task, _plant_id in annual_occurrences_all]
    annual_dispatches_all = {
        row.annual_task_id: row
        for row in db.query(PreventiveDispatch).filter(PreventiveDispatch.annual_task_id.in_(annual_ids_all)).all()
    } if annual_ids_all else {}

    def pack(window_start, window_end):
        window_items = [
            row for row in items
            if _in_period(report_by_id[row.report_id].report_date, window_start, window_end)
            and equipment_ok(row.equipment_id, row.plant_id, row.line_id)
        ]
        window_orders = [
            row for row in orders
            if _in_period(row.planned_date or row.request_date, window_start, window_end)
            and equipment_ok(row.equipment_id, row.manual_plant_id, row.manual_line_id)
            and row.status != 'Cancelled'
        ]
        window_records = [
            row for row in records
            if _in_period(row.record_date, window_start, window_end)
            and equipment_ok(row.equipment_id)
        ]
        covered_orders = {row.wo_id for row in window_items if row.wo_id}
        accepted_items = [
            row for row in window_items
            if report_by_id[row.report_id].status == 'Approved'
        ]
        hours = _blank_hours()
        downtime_hours = _blank_hours()
        availability_downtime_by_day = {}
        for row in accepted_items:
            kind = row.maintenance_type if row.maintenance_type in hours else 'Routine'
            item_hours = _report_hours(row)
            hours[kind] += item_hours
            # Friday reports remain in maintenance-type percentages and records,
            # while their shutdown time is omitted from downtime-based KPIs.
            if not _report_received_on_friday(report_by_id[row.report_id]):
                downtime_hours[kind] += item_hours
                if kind in {'Preventive', 'Corrective', 'Emergency'}:
                    report_day = report_by_id[row.report_id].report_date
                    if isinstance(report_day, datetime):
                        report_day = report_day.date()
                    if report_day:
                        availability_downtime_by_day[report_day] = availability_downtime_by_day.get(report_day, 0.0) + item_hours
        for order in window_orders:
            if order.work_order_id in covered_orders:
                continue
            kind = order.work_order_type if order.work_order_type in hours else 'Routine'
            order_hours = _order_hours(order)
            hours[kind] += order_hours
            downtime_hours[kind] += order_hours
            if kind in {'Preventive', 'Corrective', 'Emergency'}:
                order_day = order.planned_date or order.request_date
                if isinstance(order_day, datetime):
                    order_day = order_day.date()
                if order_day:
                    availability_downtime_by_day[order_day] = availability_downtime_by_day.get(order_day, 0.0) + order_hours
        for name in hours:
            hours[name] = round(hours[name], 2)
            downtime_hours[name] = round(downtime_hours[name], 2)
        total_hours = round(sum(hours.values()), 2)
        order_counts = {name: 0 for name in HOUR_TYPES}
        for order in window_orders:
            kind = order.work_order_type if order.work_order_type in order_counts else 'Routine'
            order_counts[kind] += 1
        scheduled_down = downtime_hours['Preventive']
        unscheduled_down = round(downtime_hours['Corrective'] + downtime_hours['Emergency'], 2)
        total_down = round(scheduled_down + unscheduled_down, 2)

        def report_counts_for_time(report):
            if report.status not in RECEIVED_REPORTS or not _in_period(report.report_date, window_start, window_end):
                return False
            if not scoped:
                return True
            linked = items_by_report.get(report.id, [])
            if any(equipment_ok(row.equipment_id, row.plant_id, row.line_id) for row in linked):
                return True
            if line_id or equipment_id:
                return False
            return report.plant_id in plant_ids

        utilization_reports_rows = [row for row in reports if report_counts_for_time(row)]
        utilization_reports = len(utilization_reports_rows)
        utilization_available = round(sum(report_shift_duration(row) for row in utilization_reports_rows), 2)
        utilization_operating = round(max(utilization_available - total_down, 0), 2)

        asset_count = len(equipment_ids) if scoped else len({row.equipment_id for row in equipment})
        if asset_count == 0:
            asset_count = len({row.equipment_id or row.equipment_code for row in window_items if row.equipment_id or row.equipment_code})
        idle = 0.0
        window_days = max((window_end - window_start).days + 1, 1)
        # Expected = calendar days × Work day (16/24). Shared for all plants — never × plant/equipment count.
        expected_work = period_work_hours(window_start, window_end, hours_by_date, basis_hours)
        available = expected_work
        # Each day contributes its own operating hours; downtime beyond the day's
        # available hours cannot reduce operating time below zero or spill to another day.
        tracked_work = tracked_work_hours(
            window_start, window_end, hours_by_date, availability_downtime_by_day, basis_hours,
        )
        uptime = tracked_work
        operating = tracked_work
        today_hours = basis_hours
        activity_day_count = window_days

        failure_orders = [row for row in window_orders if row.work_order_type in FAILURE_TYPES]
        failure_ids = {row.work_order_id for row in failure_orders}
        extra_failures = [
            row for row in window_records
            if row.record_type in FAILURE_TYPES and row.wo_id not in failure_ids
        ]
        failures = len(failure_orders) + len(extra_failures)
        corrective_orders = [row for row in failure_orders if row.work_order_type == 'Corrective']
        corrective_hours = downtime_hours['Corrective']
        # MTTR uses total repair/failure downtime over all incidents in the filter scope.
        repair_hours = round(downtime_hours['Corrective'] + downtime_hours['Emergency'], 2)
        repair_events = failures

        late_pm_ids = set()
        for order in window_orders:
            if order.work_order_type != 'Preventive' or not order.pm_id or order.status not in CLOSED:
                continue
            finished = order.closing_date.date() if order.closing_date else (order.end_time.date() if order.end_time else None)
            if finished and order.planned_date and finished > order.planned_date:
                late_pm_ids.add(order.pm_id)
        due_plans = []
        overdue_plans = []
        on_time = 0
        for plan in plans:
            if not equipment_ok(plan.equipment_id, plan.manual_plant_id, plan.manual_line_id):
                continue
            due_in_window = bool(plan.next_due_date and window_start <= plan.next_due_date <= window_end)
            completed_in_window = _in_period(plan.last_pm_date, window_start, window_end)
            if not due_in_window and not completed_in_window:
                continue
            due_plans.append(plan)
            overdue_now = bool(plan.next_due_date and plan.next_due_date < today)
            if completed_in_window and plan.pm_id not in late_pm_ids and not overdue_now:
                on_time += 1
        annual_occurrences = [
            (task, task_plant_id)
            for task, task_plant_id in annual_occurrences_all
            if window_start <= task.work_date <= min(window_end, today)
        ]
        for task, task_plant_id in annual_occurrences:
            if not equipment_ok(task.machine_code, task_plant_id):
                continue
            if technician_id and task.technician_id != technician_id:
                continue
            due_plans.append(task)
            dispatch = annual_dispatches_all.get(task.id)
            if dispatch and dispatch.status == 'Accepted' and dispatch.accepted_at:
                if dispatch.accepted_at.date() <= task.work_date:
                    on_time += 1
                else:
                    overdue_plans.append(task)
            elif dispatch and dispatch.status == 'Expired':
                overdue_plans.append(task)
            elif task.work_date + timedelta(days=7) <= today:
                overdue_plans.append(task)
        overdue_plans.extend(
            row for row in plans
            if row.next_due_date and row.next_due_date < today
            and equipment_ok(row.equipment_id, row.manual_plant_id, row.manual_line_id)
        )
        scope_plans = [
            row for row in plans
            if equipment_ok(row.equipment_id, row.manual_plant_id, row.manual_line_id)
        ]
        planned = len([row for row in scope_plans if not row.added_unplanned])
        unplanned = len([row for row in scope_plans if row.added_unplanned])
        preventive_items = [row for row in window_items if row.maintenance_type == 'Preventive']
        if preventive_items:
            plan_by_id = {row.pm_id: row for row in scope_plans}
            unplanned = len([row for row in preventive_items if row.pm_id and plan_by_id.get(row.pm_id) and plan_by_id[row.pm_id].added_unplanned])
            planned = len(preventive_items) - unplanned
        planned += len([task for task, task_plant_id in annual_occurrences if equipment_ok(task.machine_code, task_plant_id) and (not technician_id or task.technician_id == technician_id)])

        scheduled_orders = [row for row in window_orders if row.work_order_type != 'Emergency']
        scheduled_done = [row for row in scheduled_orders if row.status in CLOSED]
        issued = window_orders
        completed = [row for row in issued if row.status in CLOSED]
        open_orders = [row for row in issued if row.status not in CLOSED]
        overdue_orders = []
        aging = {'1-7': 0, '8-30': 0, '31+': 0}
        for order in issued:
            due = order.planned_date
            if due and due < today and order.status not in CLOSED:
                overdue_orders.append(order)
                age = (today - due).days
                if age <= 7:
                    aging['1-7'] += 1
                elif age <= 30:
                    aging['8-30'] += 1
                else:
                    aging['31+'] += 1

        def located(item):
            registered = equipment_by_id.get(item.equipment_id)
            report = report_by_id[item.report_id]
            item_plant = item.plant_id or (registered.plant_id if registered else None) or report.plant_id
            item_line = item.line_id or (registered.line_id if registered else None)
            if not item_line and item.entered_line_number and item_plant:
                match = line_by_number.get((item_plant, str(item.entered_line_number).strip()))
                if match:
                    item_line = match.line_id
            return item_plant, item_line

        grouped = {}
        grouped_count = {}

        def chart_key(item_plant, item_line):
            if equipment_id:
                return equipment_id
            if line_id:
                return line_id
            if single_plant:
                return item_line or 'unassigned'
            return item_plant or 'unassigned'

        def add_downtime(key, day_value, amount):
            if not key or amount is None:
                return
            hours_value = max(float(amount), 0)
            if isinstance(day_value, datetime):
                day_value = day_value.date()
            if not day_value:
                return
            day_key = day_value.isoformat() if hasattr(day_value, 'isoformat') else str(day_value)
            bucket = grouped.setdefault(key, {})
            bucket[day_key] = bucket.get(day_key, 0) + hours_value
            if hours_value > 0:
                grouped_count[key] = grouped_count.get(key, 0) + 1

        for row in accepted_items:
            if row.maintenance_type not in FAILURE_TYPES and row.maintenance_type != 'Preventive':
                continue
            if _report_received_on_friday(report_by_id[row.report_id]):
                continue
            item_plant, item_line = located(row)
            add_downtime(chart_key(item_plant, item_line), report_by_id[row.report_id].report_date, _report_hours(row))

        # Work-order downtime also belongs on each plant/line bar (skip items already counted from reports).
        for order in window_orders:
            if order.work_order_id in covered_orders:
                continue
            if order.work_order_type not in FAILURE_TYPES and order.work_order_type != 'Preventive':
                continue
            registered = equipment_by_id.get(order.equipment_id)
            item_plant = (registered.plant_id if registered else None) or order.manual_plant_id
            item_line = (registered.line_id if registered else None) or order.manual_line_id
            add_downtime(
                chart_key(item_plant, item_line),
                order.planned_date or order.request_date,
                _order_hours(order),
            )

        if line_id:
            chosen = line_by_id.get(line_id)
            catalog = [(line_id, chosen.name if chosen else line_id)]
            trend_by = 'line'
        elif equipment_id:
            chosen = equipment_by_id.get(equipment_id)
            catalog = [(equipment_id, f'{chosen.name} ({equipment_id})' if chosen else equipment_id)]
            trend_by = 'equipment'
        elif single_plant:
            catalog = [
                (row.line_id, row.name)
                for row in sorted(plant_lines, key=lambda row: (str(row.line_number or ''), row.name))
                if row.plant_id == single_plant
            ]
            trend_by = 'line'
        elif plant_ids:
            catalog = [
                (row.plant_id, row.name)
                for row in sorted(plants, key=lambda row: row.name)
                if row.plant_id in plant_ids
            ]
            trend_by = 'plant'
        else:
            catalog = [(row.plant_id, row.name) for row in sorted(plants, key=lambda row: row.name)]
            trend_by = 'plant'
        if grouped.get('unassigned') and not any(key == 'unassigned' for key, _name in catalog):
            catalog.append(('unassigned', 'Unassigned'))
        known = {key for key, _name in catalog}
        for key in grouped:
            if key in known:
                continue
            line = line_by_id.get(key)
            catalog.append((key, plant_name.get(key) or (line.name if line else key)))

        dates = []
        cursor = max(window_start, window_end - timedelta(days=11))
        while cursor <= window_end:
            dates.append(cursor.isoformat())
            cursor += timedelta(days=1)
        trend_series = []
        total_by_day = {day: 0.0 for day in dates}
        for key, label in catalog:
            points = []
            for day in dates:
                value = round(grouped.get(key, {}).get(day, 0), 2)
                total_by_day[day] += value
                points.append({'date': day, 'hours': value})
            trend_series.append({'id': key, 'name': label, 'points': points})
        trend = [{'date': day, 'hours': round(total_by_day[day], 2)} for day in dates]

        # Downtime bars by plant/line (or equipment), with Availability on the line.
        # The date filter sets the period; categories are plants, or lines when one plant is selected.
        assets_by_key = {}
        for row in all_equipment:
            if plant_ids and row.plant_id not in plant_ids:
                continue
            if line_id and row.line_id != line_id:
                continue
            if equipment_id and row.equipment_id != equipment_id:
                continue
            if equipment_id:
                asset_key = equipment_id
            elif line_id:
                asset_key = line_id
            elif single_plant:
                asset_key = row.line_id or 'unassigned'
            else:
                asset_key = row.plant_id or 'unassigned'
            assets_by_key[asset_key] = assets_by_key.get(asset_key, 0) + 1

        def chart_key_for_equipment(code, plant=None, line=None):
            if equipment_id:
                return equipment_id
            if line_id:
                return line_id
            if single_plant:
                return line or 'unassigned'
            return plant or 'unassigned'

        # Same Work day basis for every plant/line bar (16/24 for the period — not × assets).
        expected_h = period_work_hours(window_start, window_end, hours_by_date, basis_hours)

        # One black bar per plant (or per line when a single plant is selected) — never merge plants.
        pareto = []
        for key, label in catalog:
            if key == 'unassigned' and not grouped.get(key):
                continue
            category_hours = round(sum(grouped.get(key, {}).values()), 2)
            count = int(grouped_count.get(key, 0))
            tracked_h = tracked_work_hours(
                window_start, window_end, hours_by_date, grouped.get(key, {}), basis_hours,
            )
            pareto.append({
                'id': key,
                'name': label,
                'count': count,
                'hours': category_hours,
                'availability': _pct(tracked_h, expected_h) if expected_h else None,
            })
        # Keep every plant/line visible; only trim when the list is very long.
        pareto.sort(key=lambda row: (-row['hours'], -row['count'], str(row['name']).lower()))
        if trend_by in ('plant', 'line'):
            pareto = pareto[:24]
        else:
            pareto = [row for row in pareto if row['count'] > 0 or row['hours'] > 0][:12]
        total_hours_pareto = sum(row['hours'] for row in pareto) or 1
        running = 0.0
        for row in pareto:
            running += row['hours']
            row['cumulative_pct'] = round(100 * running / total_hours_pareto, 1)

        return {
            'availability': _pct(tracked_work, expected_work) if expected_work else None,
            'tracked_work_h': tracked_work if expected_work else 0,
            'expected_work_h': expected_work,
            'hours_per_day': today_hours,
            'activity_equipment_days': activity_day_count,
            'uptime_h': tracked_work if expected_work else 0,
            'available_h': expected_work,
            'idle_h': idle,
            'downtime_h': total_down,
            'scheduled_downtime_h': scheduled_down,
            'unscheduled_downtime_h': unscheduled_down,
            'operating_h': tracked_work if expected_work else 0,
            'utilization': _pct(utilization_operating, utilization_available),
            'utilization_operating_h': utilization_operating,
            'utilization_available_h': utilization_available,
            'utilization_reports': utilization_reports,
            # Hours form (operating ÷ failures) kept for detail; KPI card uses percentage.
            'mtbf_h': (
                _per(max(operating, 0), failures)
                if available and failures > 0 and repair_hours > 0
                else None
            ),
            # MTBF % = operating ÷ (operating + repair downtime) × 100 within filter scope.
            'mtbf': (
                100.0 if available and repair_hours <= 0 and operating > 0
                else _pct(max(operating, 0), max(operating, 0) + repair_hours)
                if available and (operating > 0 or repair_hours > 0)
                else None
            ),
            'reliability': _reliability(
                max(operating, 0) if available else 0,
                _per(max(operating, 0), failures) if available and failures > 0 and repair_hours > 0 else None,
            ),
            'mttr': _per(repair_hours, repair_events) if repair_events and repair_hours > 0 else None,
            'repair_hours': repair_hours,
            'repair_events': repair_events,
            'failures': failures,
            'corrective_events': len(corrective_orders),
            'corrective_hours': corrective_hours,
            'failure_rate_1000h': round(failures / max(operating, 0) * 1000, 2) if operating > 0 else None,
            'pm_compliance': _pct(on_time, len(due_plans)),
            'pm_on_time': on_time,
            'pm_due': len(due_plans),
            'pm_overdue': len(overdue_plans),
            'pm_overdue_pct': _pct(len(overdue_plans), len(due_plans)),
            'planned_pm': planned,
            'unplanned_pm': unplanned,
            'pm_total': planned + unplanned,
            'planned_pm_pct': _pct(planned, planned + unplanned),
            'unplanned_pm_pct': _pct(unplanned, planned + unplanned),
            'hours': hours,
            'total_hours': total_hours,
            'order_counts': order_counts,
            'corrective_pct': _pct(hours['Corrective'], total_hours),
            'preventive_pct': _pct(hours['Preventive'], total_hours),
            'emergency_to_routine': _pct(hours['Emergency'], hours['Routine']),
            'emergency_to_preventive': _pct(hours['Emergency'], hours['Preventive']),
            'wo_schedule': _pct(len(scheduled_done), len(scheduled_orders)),
            'wo_scheduled': len(scheduled_orders),
            'wo_scheduled_done': len(scheduled_done),
            'wo_completion': _pct(len(completed), len(issued)),
            'wo_issued': len(issued),
            'wo_completed': len(completed),
            'wo_open': len(open_orders),
            'backlog': _pct(len(open_orders), len(issued)),
            'wo_overdue': len(overdue_orders),
            'wo_overdue_pct': _pct(len(overdue_orders), len(issued)),
            'wo_aging': aging,
            'equipment_count': asset_count,
            'trend': trend[-12:],
            'trend_by': trend_by,
            'trend_series': trend_series,
            'pareto': pareto,
        }

    current = pack(start, end)
    history = []
    bucket_count = min(365, days)
    for index in range(bucket_count):
        offset_start = (days * index) // bucket_count
        offset_end = max(offset_start, (days * (index + 1)) // bucket_count - 1)
        bucket_start = start + timedelta(days=offset_start)
        bucket_end = min(end, start + timedelta(days=offset_end))
        bucket = pack(bucket_start, bucket_end)
        history.append({
            'date': bucket_start.isoformat(),
            'to': bucket_end.isoformat(),
            **{key: bucket.get(key) for key in (
                'pm_overdue', 'planned_pm_pct', 'unplanned_pm_pct', 'corrective_pct',
                'preventive_pct', 'utilization', 'reliability', 'emergency_to_routine',
                'emergency_to_preventive', 'wo_schedule', 'wo_overdue', 'backlog',
                'failures', 'failure_rate_1000h',
            )},
            'emergency_hours': (bucket.get('hours') or {}).get('Emergency', 0),
            'routine_hours': (bucket.get('hours') or {}).get('Routine', 0),
            'preventive_hours': (bucket.get('hours') or {}).get('Preventive', 0),
        })
    previous = pack(previous_start, previous_end)
    life = []
    for row in components:
        if not equipment_ok(row.equipment_id) or not row.installation_date:
            continue
        finish = row.removal_date or today
        life.append({
            'component_id': row.component_id,
            'name': row.name,
            'equipment_id': row.equipment_id,
            'life_days': (finish - row.installation_date).days,
            'in_service': row.removal_date is None,
        })
    life.sort(key=lambda row: row['life_days'], reverse=True)
    targets = _targets_for(db, single_plant, line_id, equipment_id)
    current.update({
        'history': history,
        'period': {'from': start.isoformat(), 'to': end.isoformat(), 'days': days},
        'previous': {key: previous.get(key) for key in (
            'availability', 'mtbf', 'mttr', 'pm_compliance', 'downtime_h', 'failures',
            'planned_pm_pct', 'unplanned_pm_pct', 'corrective_pct', 'preventive_pct',
            'wo_schedule', 'wo_completion', 'wo_overdue', 'failure_rate_1000h', 'pm_overdue',
        )},
        'components': life[:8],
        'targets': targets,
        'component_life_avg': round(sum(row['life_days'] for row in life) / len(life), 1) if life else None,
        'work_day': work_day_status(db),
    })
    return current


def _targets_for(db, plant_id, line_id, equipment_id):
    rows = db.query(KpiTarget).all()
    chosen = {}
    for row in rows:
        score = 0
        if row.equipment_id:
            if row.equipment_id != equipment_id:
                continue
            score = 3
        elif row.line_id:
            if row.line_id != line_id or equipment_id:
                continue
            score = 2
        elif row.plant_id:
            if row.plant_id != plant_id or line_id or equipment_id:
                continue
            score = 1
        elif plant_id or line_id or equipment_id:
            score = 0
        else:
            score = 0
        current = chosen.get(row.metric)
        if current is None or score >= current[0]:
            chosen[row.metric] = (score, row.target_value)
    return {metric: value for metric, (score, value) in chosen.items()}


def save_kpi_target(db, metric, target_value, plant_id=None, line_id=None, equipment_id=None):
    row = db.query(KpiTarget).filter_by(
        metric=metric, plant_id=plant_id, line_id=line_id, equipment_id=equipment_id,
    ).first()
    if row is None:
        row = KpiTarget(metric=metric, plant_id=plant_id, line_id=line_id, equipment_id=equipment_id, target_value=target_value)
        db.add(row)
    else:
        row.target_value = target_value
    db.commit()
    return row
