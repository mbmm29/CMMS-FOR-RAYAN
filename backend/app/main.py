import base64
import binascii
from html import escape as html_escape
import io
import os
import re
import shutil
import subprocess
import tempfile
import zipfile
from datetime import date, datetime, timedelta, timezone
import json
import logging
import secrets
import threading
from pathlib import Path
from urllib.parse import quote
from xml.etree import ElementTree as ET
from fastapi import FastAPI, Depends, HTTPException, File, Form, UploadFile, Query, Request
from fastapi.security import HTTPBearer, HTTPAuthorizationCredentials
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse, Response
from fastapi.staticfiles import StaticFiles
from sqlalchemy.orm import Session
from sqlalchemy import and_, event, func, or_, inspect, text
from .database import Base, engine, get_db, SessionLocal
from .models import *
from .schemas import *
from .security import *
from .kpi import compute_kpi, save_kpi_target, save_work_day, work_day_status
from .motor_catalog import OIL_CONDITIONS, OIL_LEVELS, motor_catalog_payload, motor_place, motor_sheet_allowed
from .push_notices import (
    clear_work_order_push,
    public_key as push_public_key,
    queue_critical_stock_pushes,
    queue_engineer_pushes,
    queue_preventive_dispatch_pushes,
    queue_work_order_pushes,
    save_subscription,
    send_test_push,
    start_phone_notices,
    subscription_count,
)
from weasyprint import HTML

logger = logging.getLogger(__name__)

Base.metadata.create_all(bind=engine)

def derived_order_code(plant_id):
    """Turn a plant id such as FM01 into the work-order code FM1."""
    raw = re.sub(r'[^A-Za-z0-9]', '', plant_id or '').upper()
    match = re.fullmatch(r'([A-Z]+?)0*([0-9]+)', raw)
    if match and match.group(1):
        raw = match.group(1) + str(int(match.group(2)))
    raw = raw[:12]
    if re.fullmatch(r'[A-Z][A-Z0-9]{1,11}', raw):
        return raw
    return None


def normalize_order_code(value):
    code = re.sub(r'[^A-Za-z0-9]', '', (value or '')).upper()
    if not re.fullmatch(r'[A-Z][A-Z0-9]{1,11}', code):
        raise HTTPException(400, 'Enter a work order code such as FM1.')
    return code


def assign_missing_order_codes():
    """Give each existing plant its own work-order code without renaming anything."""
    db = SessionLocal()
    try:
        plants = db.query(Plant).order_by(Plant.plant_id).all()
        used = {(row.order_code or '').upper() for row in plants if row.order_code}
        changed = False
        for plant in plants:
            if (plant.order_code or '').strip():
                continue
            code = derived_order_code(plant.plant_id)
            if not code or code in used:
                continue
            plant.order_code = code
            used.add(code)
            changed = True
        if changed:
            db.commit()
        else:
            db.rollback()
    except Exception:
        db.rollback()
    finally:
        db.close()


def ensure_additive_columns():
    """Add missing columns required by the live report workflow.

    This is deliberately additive so existing CMMS records remain intact.
    Proper Alembic migrations should replace it before production deployment.
    """
    inspector = inspect(engine)
    try:
        tables = set(inspector.get_table_names())
        if 'technician_plants' not in tables:
            TechnicianPlant.__table__.create(bind=engine, checkfirst=True)
            tables = set(inspect(engine).get_table_names())
        if 'work_schedules' in tables:
            existing = {c['name'] for c in inspector.get_columns('work_schedules')}
            if 'plant_id' not in existing:
                with engine.begin() as conn:
                    conn.execute(text('ALTER TABLE work_schedules ADD COLUMN plant_id VARCHAR(50)'))
            with engine.begin() as conn:
                conn.execute(text('CREATE INDEX IF NOT EXISTS ix_work_schedules_plant_id ON work_schedules (plant_id)'))
                if engine.dialect.name == 'postgresql':
                    conn.execute(text('ALTER TABLE work_schedules DROP CONSTRAINT IF EXISTS uq_work_schedule_technician_date'))
                    conn.execute(text('CREATE UNIQUE INDEX IF NOT EXISTS uq_work_schedule_technician_date_plant ON work_schedules (technician_id, work_date, plant_id)'))
        for table in (AppSecret.__table__, PushSubscription.__table__, PushDelivery.__table__):
            if table.name not in tables:
                table.create(bind=engine, checkfirst=True)
        tables = set(inspect(engine).get_table_names())
        if 'daily_report_items' in tables:
            existing = {c['name'] for c in inspector.get_columns('daily_report_items')}
            additions = {
            'downtime_start': 'TIME',
            'downtime_end': 'TIME',
            'downtime_reason': 'TEXT',
                'equipment_code': 'VARCHAR(50)',
                'equipment_name': 'VARCHAR(150)',
                'plant_id': 'VARCHAR(50)',
                'line_id': 'VARCHAR(50)',
                'is_manual_entry': 'BOOLEAN DEFAULT FALSE',
                'entered_line_number': 'VARCHAR(20)',
            }
            with engine.begin() as conn:
                for name, sql_type in additions.items():
                    if name not in existing:
                        conn.execute(text(
                            f'ALTER TABLE daily_report_items ADD COLUMN {name} {sql_type}'
                        ))
        if 'daily_reports' in tables:
            existing = {c['name'] for c in inspector.get_columns('daily_reports')}
            for name in ('team_technician_ids', 'team_technicians'):
                if name not in existing:
                    with engine.begin() as conn:
                        conn.execute(text(f'ALTER TABLE daily_reports ADD COLUMN {name} TEXT'))
            if 'general_notes' not in existing:
                with engine.begin() as conn:
                    conn.execute(text('ALTER TABLE daily_reports ADD COLUMN general_notes TEXT'))
            if 'plant_id' not in existing:
                with engine.begin() as conn:
                    conn.execute(text('ALTER TABLE daily_reports ADD COLUMN plant_id VARCHAR(50)'))
            if 'return_reason' not in existing:
                with engine.begin() as conn:
                    conn.execute(text('ALTER TABLE daily_reports ADD COLUMN return_reason TEXT'))
            if 'returned_at' not in existing:
                with engine.begin() as conn:
                    conn.execute(text('ALTER TABLE daily_reports ADD COLUMN returned_at TIMESTAMP'))
            shift_col = next((c for c in inspector.get_columns('daily_reports') if c['name'] == 'shift'), None)
            shift_len = getattr(getattr(shift_col, 'type', None), 'length', None) if shift_col else None
            if shift_col is not None and (shift_len is None or int(shift_len or 0) < 60):
                with engine.begin() as conn:
                    conn.execute(text('ALTER TABLE daily_reports ALTER COLUMN shift TYPE VARCHAR(60)'))
            if 'audit_trail' in tables:
                with engine.begin() as conn:
                    conn.execute(text(
                        "UPDATE daily_reports AS report "
                        "SET returned_at = trail.created_at "
                        "FROM ("
                        "SELECT entity_id, MAX(created_at) AS created_at "
                        "FROM audit_trail "
                        "WHERE action = 'RETURN' AND entity = 'DailyReport' "
                        "GROUP BY entity_id"
                        ") AS trail "
                        "WHERE report.report_id = trail.entity_id "
                        "AND report.status = 'Returned' "
                        "AND report.returned_at IS NULL"
                    ))
        if 'machine_records' in tables:
            existing = {c['name'] for c in inspector.get_columns('machine_records')}
            with engine.begin() as conn:
                if 'daily_report_item_id' not in existing:
                    conn.execute(text('ALTER TABLE machine_records ADD COLUMN daily_report_item_id INTEGER'))
                for name in ('team_technician_ids', 'team_technicians'):
                    if name not in existing:
                        conn.execute(text(f'ALTER TABLE machine_records ADD COLUMN {name} TEXT'))
                conn.execute(text('CREATE INDEX IF NOT EXISTS ix_machine_records_daily_report_item_id ON machine_records (daily_report_item_id)'))
        for table in ('work_orders', 'pm_plans'):
            if table not in tables:
                continue
            existing = {c['name']: c for c in inspector.get_columns(table)}
            additions = {
                'manual_equipment_code': 'VARCHAR(50)',
                'manual_equipment_name': 'VARCHAR(150)',
                'manual_plant_id': 'VARCHAR(50)',
                'manual_line_id': 'VARCHAR(50)',
            }
            with engine.begin() as conn:
                for name, sql_type in additions.items():
                    if name not in existing:
                        conn.execute(text(
                            f'ALTER TABLE {table} ADD COLUMN {name} {sql_type}'
                        ))
                if 'equipment_id' in existing and not existing['equipment_id']['nullable']:
                    conn.execute(text(
                        f'ALTER TABLE {table} ALTER COLUMN equipment_id DROP NOT NULL'
                    ))
        if 'work_orders' in tables:
            existing = {c['name'] for c in inspector.get_columns('work_orders')}
            if 'records_committed' not in existing:
                with engine.begin() as conn:
                    conn.execute(text('ALTER TABLE work_orders ADD COLUMN records_committed BOOLEAN DEFAULT FALSE'))
            with engine.begin() as conn:
                if 'work_order_number' not in existing:
                    conn.execute(text('ALTER TABLE work_orders ADD COLUMN work_order_number VARCHAR(60)'))
                conn.execute(text(
                    "UPDATE work_orders SET work_order_number = work_order_id "
                    "WHERE work_order_number IS NULL AND "
                    "(COALESCE(records_committed, FALSE) = TRUE OR status IN ('In Progress', 'Completed', 'Closed'))"
                ))
                conn.execute(text(
                    "UPDATE work_orders SET records_committed = TRUE "
                    "WHERE work_order_number IS NOT NULL AND status IN ('In Progress', 'Completed', 'Closed')"
                ))
                conn.execute(text('CREATE UNIQUE INDEX IF NOT EXISTS ix_work_orders_work_order_number ON work_orders (work_order_number)'))
            if 'crew_type' not in existing:
                with engine.begin() as conn:
                    conn.execute(text('ALTER TABLE work_orders ADD COLUMN crew_type VARCHAR(30)'))
            if 'pm_details' not in existing:
                with engine.begin() as conn:
                    conn.execute(text('ALTER TABLE work_orders ADD COLUMN pm_details TEXT'))
        if 'work_order_assignments' in tables:
            existing = {c['name'] for c in inspector.get_columns('work_order_assignments')}
            additions = {
                'response': "VARCHAR(20) DEFAULT 'Pending'",
                'assigned_at': 'TIMESTAMP',
                'responded_at': 'TIMESTAMP',
            }
            with engine.begin() as conn:
                for name, sql_type in additions.items():
                    if name not in existing:
                        conn.execute(text(f'ALTER TABLE work_order_assignments ADD COLUMN {name} {sql_type}'))
                conn.execute(text("UPDATE work_order_assignments SET response = 'Pending' WHERE response IS NULL"))
                conn.execute(text('UPDATE work_order_assignments SET assigned_at = CURRENT_TIMESTAMP WHERE assigned_at IS NULL'))
        if 'plant_lines' in tables:
            existing = {c['name'] for c in inspector.get_columns('plant_lines')}
            with engine.begin() as conn:
                if 'line_number' not in existing:
                    conn.execute(text('ALTER TABLE plant_lines ADD COLUMN line_number VARCHAR(40)'))
                else:
                    line_type = next((c['type'] for c in inspector.get_columns('plant_lines') if c['name'] == 'line_number'), None)
                    if line_type is not None and 'INT' in str(line_type).upper() and engine.dialect.name == 'postgresql':
                        conn.execute(text('ALTER TABLE plant_lines ALTER COLUMN line_number TYPE VARCHAR(40) USING line_number::text'))
                conn.execute(text('''
                    UPDATE plant_lines AS line
                    SET line_number = numbered.line_number
                    FROM (
                        SELECT id, ROW_NUMBER() OVER (PARTITION BY plant_id ORDER BY id) AS line_number
                        FROM plant_lines
                        WHERE line_number IS NULL
                    ) AS numbered
                    WHERE line.id = numbered.id
                '''))
                conn.execute(text('CREATE UNIQUE INDEX IF NOT EXISTS uq_plant_line_number ON plant_lines (plant_id, line_number)'))
                conn.execute(text('CREATE UNIQUE INDEX IF NOT EXISTS uq_plant_line_number_ci ON plant_lines (plant_id, UPPER(line_number))'))
        if 'annual_pm_items' in tables:
            existing = {c['name'] for c in inspector.get_columns('annual_pm_items')}
            additions = {
                'days': "TEXT DEFAULT ''",
                'maintenance_type': "VARCHAR(40) DEFAULT 'Preventive'",
                'line_key': "VARCHAR(40) DEFAULT ''",
                'line_id': "VARCHAR(80) DEFAULT ''",
            }
            with engine.begin() as conn:
                for name, sql_type in additions.items():
                    if name not in existing:
                        conn.execute(text(f'ALTER TABLE annual_pm_items ADD COLUMN {name} {sql_type}'))
        if 'annual_pm_day_tasks' in tables:
            existing = {c['name'] for c in inspector.get_columns('annual_pm_day_tasks')}
            additions = {
                'maintenance_type': "VARCHAR(40) DEFAULT 'Preventive'",
                'source_key': "VARCHAR(40) DEFAULT ''",
                'technician_id': 'VARCHAR(50)',
                'work_order_id': 'VARCHAR(60)',
                'released_at': 'TIMESTAMP',
            }
            with engine.begin() as conn:
                for name, sql_type in additions.items():
                    if name not in existing:
                        conn.execute(text(f'ALTER TABLE annual_pm_day_tasks ADD COLUMN {name} {sql_type}'))
        if 'lubrication_lines' in tables:
            existing = {c['name'] for c in inspector.get_columns('lubrication_lines')}
            additions = {
                'work_type': "VARCHAR(30) DEFAULT ''",
                'work_order_id': 'VARCHAR(60)',
                'plant_id': 'VARCHAR(50)',
                'line_id': 'VARCHAR(50)',
            }
            with engine.begin() as conn:
                for name, sql_type in additions.items():
                    if name not in existing:
                        conn.execute(text(f'ALTER TABLE lubrication_lines ADD COLUMN {name} {sql_type}'))
        if 'motor_condition_readings' in tables:
            existing = {c['name']: c for c in inspector.get_columns('motor_condition_readings')}
            additions = {
                'plant': "VARCHAR(80) DEFAULT ''",
                'line_number': "VARCHAR(40) DEFAULT ''",
                'equipment_id': "VARCHAR(50) DEFAULT ''",
            }
            with engine.begin() as conn:
                for name, sql_type in additions.items():
                    if name not in existing:
                        conn.execute(text(f'ALTER TABLE motor_condition_readings ADD COLUMN {name} {sql_type}'))
                machine = existing.get('machine') or {}
                column_type = machine.get('type') if isinstance(machine, dict) else None
                length = getattr(column_type, 'length', None)
                if machine and (length is None or length < 150):
                    conn.execute(text('ALTER TABLE motor_condition_readings ALTER COLUMN machine TYPE VARCHAR(150)'))
        if 'equipment' in tables:
            columns = {c['name']: c for c in inspector.get_columns('equipment')}
            additions = {
                'section_id': 'VARCHAR(80)',
                'commissioning_date': 'DATE',
                'temp_limit_c': 'DOUBLE PRECISION',
            }
            with engine.begin() as conn:
                for name, sql_type in additions.items():
                    if name not in columns:
                        conn.execute(text(f'ALTER TABLE equipment ADD COLUMN {name} {sql_type}'))
                criticality = columns.get('criticality') or {}
                column_type = criticality.get('type') if isinstance(criticality, dict) else None
                length = getattr(column_type, 'length', None)
                if criticality and (length is None or length < 40):
                    conn.execute(text('ALTER TABLE equipment ALTER COLUMN criticality TYPE VARCHAR(40)'))
                    conn.execute(text("ALTER TABLE equipment ALTER COLUMN criticality SET DEFAULT 'Important'"))
        if 'spare_parts' in tables:
            existing = {c['name'] for c in inspector.get_columns('spare_parts')}
            additions = {
                'critical_qty': 'DOUBLE PRECISION',
                'shelf': 'VARCHAR(40)',
                'column_code': 'VARCHAR(40)',
            }
            with engine.begin() as conn:
                for name, sql_type in additions.items():
                    if name not in existing:
                        conn.execute(text(f'ALTER TABLE spare_parts ADD COLUMN {name} {sql_type}'))
        if 'spare_parts_orders' in tables:
            existing = {c['name'] for c in inspector.get_columns('spare_parts_orders')}
            if 'order_name' not in existing:
                with engine.begin() as conn:
                    conn.execute(text("ALTER TABLE spare_parts_orders ADD COLUMN order_name VARCHAR(180) DEFAULT ''"))
        if 'spare_parts_order_items' in tables:
            existing = {c['name'] for c in inspector.get_columns('spare_parts_order_items')}
            if 'machine_id' not in existing:
                with engine.begin() as conn:
                    conn.execute(text('ALTER TABLE spare_parts_order_items ADD COLUMN machine_id INTEGER'))
        if 'plants' in tables:
            existing = {c['name'] for c in inspector.get_columns('plants')}
            with engine.begin() as conn:
                if 'order_code' not in existing:
                    conn.execute(text('ALTER TABLE plants ADD COLUMN order_code VARCHAR(12)'))
                conn.execute(text('CREATE UNIQUE INDEX IF NOT EXISTS uq_plant_order_code ON plants (order_code)'))
        if 'lubrication_reports' in tables:
            existing = {c['name'] for c in inspector.get_columns('lubrication_reports')}
            with engine.begin() as conn:
                if 'approved_by' not in existing:
                    conn.execute(text('ALTER TABLE lubrication_reports ADD COLUMN approved_by VARCHAR(150)'))
                if 'approved_at' not in existing:
                    conn.execute(text('ALTER TABLE lubrication_reports ADD COLUMN approved_at TIMESTAMP'))
                if 'status' not in existing:
                    conn.execute(text('ALTER TABLE lubrication_reports ADD COLUMN status VARCHAR(30)'))
                    conn.execute(text(
                        "UPDATE lubrication_reports SET status = 'Approved', "
                        "approved_by = 'SYSTEM', approved_at = COALESCE(updated_at, created_at) "
                        "WHERE status IS NULL"
                    ))
                    conn.execute(text("ALTER TABLE lubrication_reports ALTER COLUMN status SET DEFAULT 'Draft'"))
    except Exception:
        # Do not prevent the API from starting because of an optional migration.
        # The error will be visible in the application logs.
        pass

ensure_additive_columns()
assign_missing_order_codes()


def maybe_normalize_equipment_ids():
    """Strip letter prefixes and dashes from equipment codes (digits only)."""
    db = SessionLocal()
    try:
        from .equipment_code_normalize import maybe_normalize_equipment_codes
        maybe_normalize_equipment_codes(db)
    except Exception:
        try:
            db.rollback()
        except Exception:
            pass
    finally:
        db.close()


def maybe_import_equipment_catalog():
    """Load Add Equipment.xlsx once when the catalog marker is not in the database yet."""
    db = SessionLocal()
    try:
        if db.query(Equipment).filter(
            Equipment.equipment_id.in_(('1062', '10621', '10622', 'A-1062', 'B-1062'))
        ).first():
            return
        from .equipment_catalog_import import import_equipment_catalog
        import_equipment_catalog(db, update_existing=True)
    except Exception:
        try:
            db.rollback()
        except Exception:
            pass
    finally:
        db.close()


def maybe_dedupe_spare_part_numbers():
    """Merge duplicate Part No. / رقم المادة rows, then enforce one row per material number."""
    db = SessionLocal()
    try:
        from .spare_parts_import import dedupe_spare_parts_by_part_number
        dedupe_spare_parts_by_part_number(db)
    except Exception:
        try:
            db.rollback()
        except Exception:
            pass
    finally:
        db.close()
    try:
        with engine.begin() as conn:
            conn.execute(text(
                'CREATE UNIQUE INDEX IF NOT EXISTS uq_spare_parts_part_number_lower '
                'ON spare_parts (lower(btrim(part_number)))'
            ))
    except Exception:
        pass


def maybe_import_mekanik_spare_parts():
    """Load mechanical warehouse parts once; Category links run only during that import."""
    db = SessionLocal()
    try:
        from .spare_parts_import import import_mekanik_spare_parts
        loaded = db.query(SparePart).filter(SparePart.notes == 'ميكانيك.pdf').count()
        if loaded < 2500:
            import_mekanik_spare_parts(db, update_existing=True)
    except Exception:
        try:
            db.rollback()
        except Exception:
            pass
    finally:
        db.close()


def run_deferred_boot_jobs():
    """Heavy one-time catalog work after the HTTP port is open (avoids Render 502)."""
    try:
        maybe_normalize_equipment_ids()
    except Exception:
        pass
    try:
        maybe_import_equipment_catalog()
    except Exception:
        pass
    try:
        maybe_dedupe_spare_part_numbers()
    except Exception:
        pass
    try:
        maybe_import_mekanik_spare_parts()
    except Exception:
        pass


# Do not block process start with catalog imports — Render health checks need /health quickly.
start_phone_notices()

app=FastAPI(title='Mechanical Maintenance CMMS API',version='2.0.0')

# This API authenticates requests with an Authorization header, not cookies.
# Keep the browser origins explicit so another website cannot use the API.
cors_origins = [
    origin.strip()
    for origin in os.getenv('CORS_ORIGINS', 'http://localhost:3000,http://localhost:4173,http://localhost:8000').split(',')
    if origin.strip()
]
# Windows browsers and local preview tools can use either localhost or
# 127.0.0.1.  They are different web origins, so both must be allowed or the
# browser blocks the request and reports only "Failed to fetch".
for local_origin in (
    'http://127.0.0.1:3000',
    'http://127.0.0.1:4173',
    'http://127.0.0.1:5500',
    'http://127.0.0.1:8000',
    'http://localhost:5500',
    'http://[::1]:8000',
    'null',
):
    if local_origin not in cors_origins:
        cors_origins.append(local_origin)
app.add_middleware(
    CORSMiddleware,
    allow_origins=cors_origins,
    # Local preview tools pick a new port each time. Loopback origins stay
    # allowed; any other website is still rejected.
    allow_origin_regex=r'https?://(localhost|127\.0\.0\.1|\[::1\])(:\d+)?',
    allow_credentials=False,
    allow_methods=['GET', 'POST', 'PUT', 'DELETE'],
    allow_headers=['Authorization', 'Content-Type'],
)

ROLES = {
    'SYSTEM_DEVELOPER',
    'MAINTENANCE_ENGINEER',
    'TECHNICIAN',
    'LUBRICATION_TECHNICIAN',
    'ADMINISTRATOR_VIEWER',
}

ENGINEER = {
    'SYSTEM_DEVELOPER',
    'MAINTENANCE_ENGINEER',
}

DEVELOPER = {
    'SYSTEM_DEVELOPER',
}

TECHNICIAN = {
    'TECHNICIAN',
    'LUBRICATION_TECHNICIAN',
}

def is_technician_account(account) -> bool:
    role = account if isinstance(account, str) else getattr(account, 'role', None)
    return role in TECHNICIAN

VIEWER = {
    'ADMINISTRATOR_VIEWER',
}

MOTOR = ENGINEER | {'LUBRICATION_TECHNICIAN'}
security = HTTPBearer()


def auth(
    credentials: HTTPAuthorizationCredentials = Depends(security),
    db: Session = Depends(get_db)
):
    try:
        payload = decode_token(credentials.credentials)
    except Exception:
        raise HTTPException(
            status_code=401,
            detail="Invalid token"
        )

    u = db.get(User, int(payload["sub"]))

    if not u or not u.is_active:
        raise HTTPException(
            status_code=401,
            detail="Inactive account"
        )

    return u
def role(*roles):
    def dep(u=Depends(auth)):
        if u.role not in roles: raise HTTPException(403,'Insufficient permission')
        return u
    return dep

def audit(db,u,action,entity,entity_id=None,old=None,new=None):
    db.add(AuditTrail(user_id=u.id if u else None,username=u.username if u else 'SYSTEM',action=action,entity=entity,entity_id=str(entity_id) if entity_id is not None else None,old_value=json.dumps(old,default=str) if old is not None else None,new_value=json.dumps(new,default=str) if new is not None else None))

def notify(db,user_id,title,message,kind='info',related_id=None):
    db.add(Notification(user_id=user_id,title=title,message=message,kind=kind,related_id=related_id))

def new_id(db, model, column, prefix):
    n=db.query(model).count()+1
    while db.query(model).filter(column==f'{prefix}-{n:05d}').first(): n+=1
    return f'{prefix}-{n:05d}'


def next_year_report_id(db, model, column, prefix, year):
    """Next DR/LR-style id for a year, skipping gaps and already-used numbers."""
    stem = f'{prefix}-{int(year)}-'
    highest = 0
    for (value,) in db.query(column).filter(column.like(f'{stem}%')).all():
        tail = str(value or '')[len(stem):]
        if tail.isdigit():
            highest = max(highest, int(tail))
    number = highest + 1
    report_id = f'{stem}{number:05d}'
    while db.query(model).filter(column == report_id).first():
        number += 1
        report_id = f'{stem}{number:05d}'
    return report_id

def bootstrap_system(db: Session) -> bool:
    """Provision the local system-developer account and baseline reference data.

    Existing user accounts are never changed, except for the explicitly named
    bootstrap account when a one-time password reset is requested through the
    environment.  This makes an interrupted first setup recoverable without
    turning every application restart into a password reset.
    """
    if os.getenv('ALLOW_DEMO_SEED', '').lower() not in {'1', 'true', 'yes'}:
        return False
    username = os.getenv('BOOTSTRAP_USERNAME', '').strip()
    password = os.getenv('BOOTSTRAP_PASSWORD', '')
    full_name = os.getenv('BOOTSTRAP_FULL_NAME', 'System Programmer').strip()
    reset_password = os.getenv('BOOTSTRAP_RESET_PASSWORD', '').lower() in {'1', 'true', 'yes'}
    if not username or not password:
        raise RuntimeError('Bootstrap account environment variables are not configured')
    created = False
    programmer = db.query(User).filter(User.username == username).first()
    if not programmer:
        programmer = User(username=username, password_hash=hash_password(password), full_name=full_name, role='SYSTEM_DEVELOPER')
        db.add(programmer)
        created = True
    else:
        # The designated programmer account must retain full control, while
        # every other account stays untouched.
        programmer.full_name = full_name
        programmer.role = 'SYSTEM_DEVELOPER'
        programmer.is_active = True
        if reset_password:
            programmer.password_hash = hash_password(password)
        created = True

    # Baseline sample plant/line/equipment is for first install only.
    # Never recreate rows the user already deleted — that made Main Plant
    # return after every API restart while ALLOW_DEMO_SEED stayed enabled.
    if db.query(Plant).count() == 0:
        db.add(Plant(plant_id='PLANT-01', name='Main Plant', order_code='PLANT1'))
        db.add(PlantLine(line_id='LINE-01', plant_id='PLANT-01', name='Production Line 01'))
        db.add(Equipment(
            equipment_id='HM-001',
            name='Hammer Mill 01',
            equipment_type='Hammer Mill',
            plant_id='PLANT-01',
            line_id='LINE-01',
            status='Running',
        ))
    if db.query(Technician).count() == 0:
        db.add(Technician(technician_id='TECH-001', name='Maintenance Technician'))
    db.commit()
    return created

@app.on_event('startup')
def create_bootstrap_system():
    db = SessionLocal()
    try:
        bootstrap_system(db)
        # Repair legacy technician logins that were created before the user
        # account screen began creating the matching technician profile.
        for account in db.query(User).filter(User.role.in_(tuple(TECHNICIAN))).all():
            provision_technician_profile(db, account)
        db.commit()
        try:
            collapse_duplicate_machine_logs(db)
            db.commit()
        except Exception:
            db.rollback()
        try:
            backfill_approved_daily_report_machine_logs(db)
            db.commit()
        except Exception:
            db.rollback()
        try:
            release_due_corrective_orders(db)
            events = sync_preventive_dispatches(db)
            db.commit()
            if events:
                queue_engineer_pushes(events)
        except Exception:
            db.rollback()
    finally:
        db.close()
    start_corrective_release_worker()
    start_preventive_dispatch_worker()
    threading.Thread(target=run_deferred_boot_jobs, name='boot-catalog', daemon=True).start()

@app.get('/health')
def health(): return {'status':'ok','version':'2.0.0'}

def ensure_technician_plants_table() -> bool:
    """Create technician_plants outside any request transaction when missing."""
    try:
        if 'technician_plants' not in set(inspect(engine).get_table_names()):
            TechnicianPlant.__table__.create(bind=engine, checkfirst=True)
        return True
    except Exception:
        return False


def technician_plant_ids(db: Session, technician_id: str | None) -> list[str]:
    """Plant access for a technician.

    Uses a separate session so a missing table or query error never rolls back
    an in-progress daily/lubrication report save (that was causing HTTP 500).
    """
    if not technician_id:
        return []
    if not ensure_technician_plants_table():
        return []
    # db is unused on purpose: plant lookup must not touch the caller's transaction.
    _ = db
    separate = SessionLocal()
    try:
        return [
            row.plant_id
            for row in separate.query(TechnicianPlant)
            .filter(TechnicianPlant.technician_id == technician_id)
            .order_by(TechnicianPlant.plant_id)
            .all()
        ]
    except Exception:
        return []
    finally:
        separate.close()


def technician_allowed_plants(db: Session, technician_id: str | None):
    """None means no plant restriction yet; a set means only those plants."""
    ids = technician_plant_ids(db, technician_id)
    return set(ids) if ids else None


def assert_technician_can_use_plant(db: Session, technician_id: str | None, plant_id: str | None):
    if not plant_id:
        return
    try:
        allowed = technician_allowed_plants(db, technician_id)
    except Exception:
        # Never block report save because plant-access lookup failed.
        return
    if allowed is not None and plant_id not in allowed:
        raise HTTPException(400, 'This plant is not assigned to the technician')


def report_save_failed(exc: Exception):
    """Surface the real failure instead of a blank HTTP 500."""
    detail = str(exc).strip() or exc.__class__.__name__
    if len(detail) > 280:
        detail = detail[:277] + '...'
    raise HTTPException(500, f'Report save failed: {detail}') from exc


def session_payload(user: User, db: Session | None = None):
    plant_ids = []
    if db is not None and user.technician_id:
        plant_ids = technician_plant_ids(db, user.technician_id)
    return {
        'access_token': create_access_token(user.id, user.username, user.role),
        'user_id': user.id,
        'username': user.username,
        'full_name': user.full_name,
        'role': user.role,
        'technician_id': user.technician_id,
        'plant_ids': plant_ids,
    }


@app.post('/login',response_model=LoginResponse)
def login(data:LoginRequest,db:Session=Depends(get_db)):
    u=db.query(User).filter(User.username==data.username).first()
    if not u or not u.is_active or not verify_password(data.password,u.password_hash): raise HTTPException(401,'Invalid username or password')
    u.last_login=datetime.utcnow(); db.commit()
    return session_payload(u, db)


@app.post('/auth/refresh', response_model=LoginResponse)
def refresh_session(db: Session = Depends(get_db), u=Depends(auth)):
    """Extend a still-valid browser session without asking for the password again."""
    account = db.query(User).filter(User.id == u.id).first()
    if not account or not account.is_active:
        raise HTTPException(401, 'Session expired')
    return session_payload(account, db)


@app.get('/me',response_model=UserOut)
def me(u=Depends(auth)): return u

def save_own_profile(db: Session, account: User, data: ProfileUpdate):
    """A person may change only their own name, username, and password."""
    full_name = (data.full_name or '').strip()
    username = (data.username or '').strip()
    if not full_name:
        raise HTTPException(400, 'Enter your name')
    if not username:
        raise HTTPException(400, 'Enter a username')
    if len(full_name) > 150 or len(username) > 80:
        raise HTTPException(400, 'Name or username is too long')
    taken = db.query(User).filter(func.lower(User.username) == username.lower(), User.id != account.id).first()
    if taken:
        raise HTTPException(409, 'Username exists')
    password = (data.password or '').strip()
    if password:
        if len(password) < 8:
            raise HTTPException(400, 'Password must be at least 8 characters')
        try:
            current_ok = bool(data.current_password) and verify_password(data.current_password, account.password_hash)
        except Exception:
            current_ok = False
        if not current_ok:
            raise HTTPException(400, 'Current password is incorrect')
        account.password_hash = hash_password(password)
    old = {'full_name': account.full_name, 'username': account.username}
    account.full_name = full_name
    account.username = username
    if account.technician_id:
        profile = db.query(Technician).filter(func.lower(Technician.technician_id) == account.technician_id.lower()).first()
        if profile:
            profile.name = full_name
    audit(db, account, 'UPDATE', 'User', account.username, old=old, new={'full_name': full_name, 'username': username, 'password_changed': bool(password)})
    db.commit()
    db.refresh(account)
    return account

@app.put('/me', response_model=UserOut)
def update_me(data: ProfileUpdate, db: Session = Depends(get_db), u=Depends(auth)):
    return save_own_profile(db, u, data)

@app.get('/users',response_model=list[UserOut])
def users(db:Session=Depends(get_db),u=Depends(role(*DEVELOPER))): return db.query(User).order_by(User.username).all()

def provision_technician_profile(db: Session, account: User):
    """Create/resolve the operational profile required by technician reports."""
    technician_id = (account.technician_id or '').strip()
    if not is_technician_account(account) or not technician_id:
        return None
    profile = db.query(Technician).filter(
        func.lower(Technician.technician_id) == technician_id.lower()
    ).first()
    if not profile:
        profile = Technician(
            technician_id=technician_id,
            name=account.full_name,
            status='Active',
        )
        db.add(profile)
        db.flush()
    account.technician_id = profile.technician_id
    return profile

@app.post('/users',response_model=UserOut)
def create_user(data:UserCreate,db:Session=Depends(get_db),u=Depends(role(*DEVELOPER))):
    if data.role not in ROLES: raise HTTPException(400,'Invalid role')
    if not data.password: raise HTTPException(400,'Password required')
    if data.role in TECHNICIAN and not (data.technician_id or '').strip():
        raise HTTPException(400, 'Technician ID is required for a technician account')
    if db.query(User).filter(User.username==data.username).first(): raise HTTPException(409,'Username exists')
    o=User(username=data.username,password_hash=hash_password(data.password),full_name=data.full_name,role=data.role,technician_id=data.technician_id,is_active=data.is_active)
    db.add(o)
    provision_technician_profile(db, o)
    audit(db,u,'CREATE','User',data.username,new=data.model_dump(exclude={'password'})); db.commit(); db.refresh(o); return o

@app.put('/users/{user_id}', response_model=UserOut)
def update_user(user_id:int, data:UserUpdate, db:Session=Depends(get_db), u=Depends(role(*DEVELOPER))):
    account = db.get(User, user_id)
    if not account:
        raise HTTPException(404, 'User not found')
    payload = data.model_dump(exclude_unset=True)
    if 'role' in payload and payload['role'] not in ROLES:
        raise HTTPException(400, 'Invalid role')
    if 'password' in payload:
        if not payload['password']:
            raise HTTPException(400, 'Password cannot be empty')
        payload['password_hash'] = hash_password(payload.pop('password'))
    old = {key: getattr(account, key) for key in payload if key != 'password_hash'}
    for key, value in payload.items():
        setattr(account, key, value)
    if is_technician_account(account) and not (account.technician_id or '').strip():
        raise HTTPException(400, 'Technician ID is required for a technician account')
    provision_technician_profile(db, account)
    audit(db, u, 'UPDATE', 'User', account.username, old=old, new=data.model_dump(exclude={'password'}, exclude_unset=True))
    db.commit(); db.refresh(account); return account

@app.delete('/users/{user_id}')
def delete_user(user_id: int, db: Session = Depends(get_db), u=Depends(role(*DEVELOPER))):
    account = db.get(User, user_id)
    if not account:
        raise HTTPException(404, 'User not found')
    if account.id == u.id:
        raise HTTPException(400, 'You cannot delete your own account')
    if account.role == 'SYSTEM_DEVELOPER' and db.query(User).filter(User.role == 'SYSTEM_DEVELOPER').count() <= 1:
        raise HTTPException(400, 'The last system administrator cannot be deleted')
    username = account.username
    audit(db, u, 'DELETE', 'User', username, old={'username': username, 'full_name': account.full_name, 'role': account.role})
    db.query(PushSubscription).filter_by(user_id=account.id).delete(synchronize_session=False)
    db.query(PushDelivery).filter_by(user_id=account.id).delete(synchronize_session=False)
    db.query(Notification).filter_by(user_id=account.id).delete(synchronize_session=False)
    db.delete(account)
    db.commit()
    return {'ok': True, 'deleted': username}

@app.get('/plants')
def plants(db:Session=Depends(get_db),u=Depends(auth)): return [as_dict(row) for row in db.query(Plant).order_by(Plant.name).all()]
@app.post('/plants')
def create_plant(data:PlantCreate,db:Session=Depends(get_db),u=Depends(role(*ENGINEER))):
    plant_id = data.plant_id.strip()
    if not plant_id or not data.name.strip():
        raise HTTPException(400, 'Plant code and name are required')
    if db.query(Plant).filter_by(plant_id=plant_id).first():
        raise HTTPException(409, 'Plant ID already exists')
    order_code = normalize_order_code(data.order_code)
    if db.query(Plant).filter(func.upper(Plant.order_code) == order_code).first():
        raise HTTPException(409, 'This work order code is already used by another plant.')
    o=Plant(plant_id=plant_id, name=data.name.strip(), order_code=order_code, active=data.active); db.add(o); audit(db,u,'CREATE','Plant',plant_id,new=data.model_dump()); db.commit(); db.refresh(o); return as_dict(o)

@app.put('/plants/{plant_id}')
def update_plant(plant_id: str, data: PlantUpdate, db: Session = Depends(get_db), u=Depends(role(*ENGINEER))):
    plant = db.query(Plant).filter_by(plant_id=plant_id).first()
    if not plant:
        raise HTTPException(404, 'Plant not found')
    changes = data.model_dump(exclude_unset=True)
    old = {'name': plant.name, 'active': plant.active, 'order_code': plant.order_code}
    if 'name' in changes:
        name = (changes['name'] or '').strip()
        if not name:
            raise HTTPException(400, 'Plant name is required')
        plant.name = name[:150]
    if 'active' in changes and changes['active'] is not None:
        plant.active = changes['active']
    if 'order_code' in changes:
        code = normalize_order_code(changes['order_code'])
        taken = db.query(Plant).filter(func.upper(Plant.order_code) == code, Plant.plant_id != plant.plant_id).first()
        if taken:
            raise HTTPException(409, 'This work order code is already used by another plant.')
        plant.order_code = code
    audit(db, u, 'UPDATE', 'Plant', plant_id, old=old, new={'name': plant.name, 'active': plant.active, 'order_code': plant.order_code})
    db.commit()
    db.refresh(plant)
    return as_dict(plant)

def active_plant_or_404(db, plant_id: str):
    plant = db.query(Plant).filter_by(plant_id=plant_id).first()
    if not plant:
        raise HTTPException(404, 'Plant not found')
    if plant.active is False:
        raise HTTPException(400, 'Choose an active plant')
    return plant
@app.get('/lines')
def lines(plant_id:str|None=None,db:Session=Depends(get_db),u=Depends(auth)):
    q=db.query(PlantLine)
    if plant_id:q=q.filter(PlantLine.plant_id==plant_id)
    return [as_dict(row) for row in q.order_by(PlantLine.name).all()]
@app.post('/lines')
def create_line(data:LineCreate,db:Session=Depends(get_db),u=Depends(role(*ENGINEER))):
    line_number = data.line_number.strip().upper()
    if not line_number or not re.fullmatch(r'[A-Z0-9]{1,40}', line_number):
        raise HTTPException(400, 'Line number must contain only English letters and numbers')
    if not db.query(Plant).filter_by(plant_id=data.plant_id).first():
        raise HTTPException(404, 'Plant not found')
    if db.query(PlantLine).filter(PlantLine.plant_id == data.plant_id, func.upper(PlantLine.line_number) == line_number).first():
        raise HTTPException(409, 'This line number already exists in the plant')
    line_id = (data.line_id or f'{data.plant_id}-L{line_number}').strip()
    if db.query(PlantLine).filter_by(line_id=line_id).first():
        raise HTTPException(409, 'Line ID already exists')
    name = (data.name or '').strip() or f'Line {line_number}'
    o=PlantLine(line_id=line_id, plant_id=data.plant_id, line_number=line_number, name=name, active=data.active)
    db.add(o); audit(db,u,'CREATE','Line',line_id,new=data.model_dump()); db.commit(); db.refresh(o); return as_dict(o)

def section_for_line(db, line_id: str, section_id: str | None):
    clean = (section_id or '').strip()
    if not clean:
        return None
    section = db.query(LineSection).filter_by(section_id=clean, line_id=line_id).first()
    if not section:
        raise HTTPException(400, 'The section does not belong to the selected line')
    return section

@app.get('/sections')
def sections(line_id: str | None = None, db: Session = Depends(get_db), u=Depends(auth)):
    query = db.query(LineSection)
    if line_id:
        query = query.filter(LineSection.line_id == line_id)
    return [as_dict(row) for row in query.order_by(LineSection.sort_order, LineSection.name).all()]

@app.post('/sections')
def create_section(data: SectionCreate, db: Session = Depends(get_db), u=Depends(role(*ENGINEER))):
    line = db.query(PlantLine).filter_by(line_id=(data.line_id or '').strip()).first()
    if not line:
        raise HTTPException(404, 'Line not found')
    name = (data.name or '').strip()
    if not name:
        raise HTTPException(400, 'Enter a section name')
    name = name[:150]
    existing = db.query(LineSection).filter_by(line_id=line.line_id).all()
    if any(row.name.casefold() == name.casefold() for row in existing):
        raise HTTPException(409, 'This section already exists on the line')
    order = max((row.sort_order or 0) for row in existing) + 1 if existing else 1
    section_id = f'{line.line_id}-S{order}'
    while db.query(LineSection).filter_by(section_id=section_id).first():
        order += 1
        section_id = f'{line.line_id}-S{order}'
    section = LineSection(section_id=section_id, line_id=line.line_id, name=name, sort_order=order)
    db.add(section)
    audit(db, u, 'CREATE', 'LineSection', section_id, new={'line_id': line.line_id, 'name': name})
    db.commit()
    db.refresh(section)
    return as_dict(section)

@app.delete('/sections/{section_id}')
def delete_section(section_id: str, db: Session = Depends(get_db), u=Depends(role(*ENGINEER))):
    section = db.query(LineSection).filter_by(section_id=section_id).first()
    if not section:
        raise HTTPException(404, 'Section not found')
    db.query(Equipment).filter(Equipment.section_id == section_id).update(
        {Equipment.section_id: None}, synchronize_session=False,
    )
    db.delete(section)
    audit(db, u, 'DELETE', 'LineSection', section_id)
    db.commit()
    return {'ok': True}

@app.get('/equipment',response_model=list[EquipmentOut])
def list_equipment(line_id:str|None=None,db:Session=Depends(get_db),u=Depends(auth)):
    q=db.query(Equipment)
    if line_id:q=q.filter(Equipment.line_id==line_id)
    return q.order_by(Equipment.equipment_id).all()


@app.post('/equipment/{equipment_id}/public-link')
def create_equipment_public_link(equipment_id: str, request: Request, plant_id: str | None = None,
                                 line_id: str | None = None, equipment_row_id: int | None = None,
                                 db: Session = Depends(get_db), u=Depends(role(*ENGINEER))):
    if equipment_row_id is not None:
        equipment = db.get(Equipment, equipment_row_id)
        if equipment and equipment.equipment_id.strip().lower() != equipment_id.strip().lower():
            equipment = None
    else:
        equipment = find_equipment(db, equipment_id, plant_id, line_id)
    if not equipment:
        raise HTTPException(404, 'Equipment not found')
    link = db.query(EquipmentPublicLink).filter_by(equipment_row_id=equipment.id).first()
    if not link:
        link = EquipmentPublicLink(equipment_row_id=equipment.id, token=secrets.token_urlsafe(36), created_by=u.username)
        db.add(link)
        audit(db, u, 'CREATE', 'EquipmentPublicLink', equipment.equipment_id, new={'plant_id': equipment.plant_id, 'line_id': equipment.line_id})
        db.commit()
        db.refresh(link)
    public_url = f'{request.base_url}public-equipment.html?token={quote(link.token)}'
    try:
        import qrcode
        from qrcode.image.svg import SvgPathImage
        qr = qrcode.QRCode(version=None, error_correction=qrcode.constants.ERROR_CORRECT_M, box_size=8, border=3)
        qr.add_data(public_url)
        qr.make(fit=True)
        image = qr.make_image(image_factory=SvgPathImage)
        stream = io.BytesIO()
        image.save(stream)
        qr_svg = stream.getvalue().decode('utf-8')
    except ImportError:
        raise HTTPException(503, 'QR code generation is unavailable.') from None
    return {'url': public_url, 'qr_svg': qr_svg}


@app.get('/public/equipment/{token}')
def public_equipment_record(token: str, db: Session = Depends(get_db)):
    link = db.query(EquipmentPublicLink).filter_by(token=token).first()
    if not link:
        raise HTTPException(404, 'This equipment link is invalid or has been removed.')
    equipment = db.get(Equipment, link.equipment_row_id)
    if not equipment:
        raise HTTPException(404, 'Equipment not found')
    plant = db.query(Plant).filter_by(plant_id=equipment.plant_id).first() if equipment.plant_id else None
    line = db.query(PlantLine).filter_by(line_id=equipment.line_id).first() if equipment.line_id else None
    section = db.query(LineSection).filter_by(section_id=equipment.section_id).first() if equipment.section_id else None

    manual_files = []
    category = (equipment.equipment_type or '').strip()
    if category:
        manual_files.extend({
            'file_id': row.id, 'filename': row.filename, 'content_type': row.content_type,
            'legacy': False, 'updated_at': row.updated_at.isoformat() if row.updated_at else None,
        } for row in db.query(EquipmentCategoryDocumentFile).filter(
            func.lower(EquipmentCategoryDocumentFile.category) == category.lower(),
            EquipmentCategoryDocumentFile.document_type == 'manual',
        ).order_by(EquipmentCategoryDocumentFile.updated_at.desc(), EquipmentCategoryDocumentFile.id.desc()).all())
        manual_files.extend({
            'file_id': None, 'filename': row.filename, 'content_type': row.content_type,
            'legacy': True, 'updated_at': row.updated_at.isoformat() if row.updated_at else None,
        } for row in db.query(EquipmentCategoryDocument).filter(
            func.lower(EquipmentCategoryDocument.category) == category.lower(),
            EquipmentCategoryDocument.document_type == 'manual',
        ).all())

    equipment_manual = db.query(SOPEquipmentManual).filter_by(equipment_id=equipment.equipment_id).first()
    category_manual = db.query(SOPCategoryManual).filter(func.lower(SOPCategoryManual.category) == category.lower()).first() if category else None
    sop_manual = None
    if equipment_manual:
        source = equipment_manual
        sop_manual = {'title': source.title, 'filename': source.filename, 'revision': source.revision, 'status': source.status, 'document': source.document}
    elif category_manual:
        source = category_manual
        sop_manual = {'title': source.title, 'filename': source.filename, 'revision': source.revision, 'status': source.status, 'document': source.document}
    else:
        legacy_manual = db.query(SOPManual).filter_by(equipment_id=equipment.equipment_id).first()
        if not legacy_manual and category:
            category_codes = [row.equipment_id for row in db.query(Equipment.equipment_id).filter(func.lower(Equipment.equipment_type) == category.lower()).all()]
            if category_codes:
                legacy_manual = db.query(SOPManual).filter(SOPManual.equipment_id.in_(category_codes)).first()
        if legacy_manual:
            sop_manual = {'title': legacy_manual.title, 'filename': legacy_manual.filename, 'document': legacy_manual.document}
        else:
            paragraphs = db.query(SOPParagraph).filter_by(equipment_id=equipment.equipment_id).order_by(SOPParagraph.position, SOPParagraph.id).all()
            if paragraphs:
                sop_manual = {'title': 'Standard operating procedure', 'document': json.dumps({'paragraphs': [row.body or '' for row in paragraphs]}, ensure_ascii=False)}

    records = db.query(MachineRecord).filter_by(equipment_id=equipment.equipment_id).order_by(MachineRecord.record_date.desc(), MachineRecord.id.desc()).all()
    duplicate_code = db.query(Equipment.id).filter_by(equipment_id=equipment.equipment_id).count() > 1
    scoped_records = []
    for row in records:
        if row.daily_report_id:
            report = db.get(DailyReport, row.daily_report_id)
            if report and report.plant_id:
                if report.plant_id != equipment.plant_id:
                    continue
                linked_item_query = db.query(DailyReportItem).filter_by(
                    report_id=row.daily_report_id, equipment_id=equipment.equipment_id,
                )
                linked_item = linked_item_query.filter(DailyReportItem.line_id == equipment.line_id).first() if duplicate_code else linked_item_query.first()
                if duplicate_code and (not linked_item or linked_item.line_id != equipment.line_id):
                    continue
                if linked_item and linked_item.line_id and linked_item.line_id != equipment.line_id:
                    continue
            elif duplicate_code:
                linked_item = db.query(DailyReportItem).filter_by(report_id=row.daily_report_id, equipment_id=equipment.equipment_id).first()
                if not linked_item or linked_item.plant_id != equipment.plant_id or (linked_item.line_id and linked_item.line_id != equipment.line_id):
                    continue
        elif row.wo_id:
            order = db.query(WorkOrder).filter_by(work_order_id=row.wo_id).first()
            if order:
                if order.manual_plant_id and order.manual_plant_id != equipment.plant_id:
                    continue
                if order.manual_line_id and order.manual_line_id != equipment.line_id:
                    continue
                if duplicate_code and not order.manual_plant_id and not order.manual_line_id:
                    continue
        elif duplicate_code:
            continue
        scoped_records.append(row)
    records = scoped_records
    tech_ids = {row.technician_id for row in records if row.technician_id}
    tech_names = {row.technician_id: row.name for row in db.query(Technician).filter(Technician.technician_id.in_(tech_ids)).all()} if tech_ids else {}
    history = [{
        'date': row.record_date.isoformat() if row.record_date else None,
        'type': row.record_type,
        'technician': row.team_technicians or tech_names.get(row.technician_id, row.technician_id) or '—',
        'description': row.description,
        'cause': row.cause,
        'action': row.action,
        'start_time': row.start_time.strftime('%H:%M') if row.start_time else None,
        'end_time': row.end_time.strftime('%H:%M') if row.end_time else None,
        'downtime_hours': row.downtime_h,
        'spare_parts': row.spare_parts,
        'work_order_id': row.wo_id,
    } for row in records]
    return {
        'equipment': {
            'equipment_id': equipment.equipment_id, 'name': equipment.name, 'category': category,
            'plant': plant.name if plant else equipment.plant_id, 'line': line.name if line else equipment.line_id,
            'line_number': line.line_number if line else None, 'section': section.name if section else None,
            'manufacturer': equipment.manufacturer, 'model': equipment.model, 'serial_number': equipment.serial_number,
            'status': equipment.status,
        },
        'manual_files': manual_files,
        'sop': sop_manual,
        'maintenance_records': history,
    }


@app.get('/public/equipment/{token}/manual')
def public_equipment_manual(token: str, file_id: int | None = None, legacy: bool = False, db: Session = Depends(get_db)):
    link = db.query(EquipmentPublicLink).filter_by(token=token).first()
    equipment = db.get(Equipment, link.equipment_row_id) if link else None
    if not equipment:
        raise HTTPException(404, 'This equipment link is invalid or has been removed.')
    row = find_equipment_category_document(db, (equipment.equipment_type or '').strip(), 'manual', file_id=file_id, legacy=legacy)
    if not row:
        raise HTTPException(404, 'No manual is published for this equipment.')
    filename = row.filename or 'manual'
    safe_name = re.sub(r'[^A-Za-z0-9._-]', '_', Path(filename).name)
    encoded_name = quote(Path(filename).name, safe='')
    return Response(content=bytes(row.data), media_type=row.content_type or 'application/octet-stream',
                    headers={'Content-Disposition': f"inline; filename=\"{safe_name}\"; filename*=UTF-8''{encoded_name}"})

EQUIPMENT_CATEGORY_FILE_TYPES = {
    'manual': {'pdf': 'application/pdf', 'xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
               'xls': 'application/vnd.ms-excel', 'docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
               'doc': 'application/msword', 'png': 'image/png', 'jpg': 'image/jpeg', 'jpeg': 'image/jpeg',
               'txt': 'text/plain', 'csv': 'text/csv'},
    'spare-parts': {'pdf': 'application/pdf', 'xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
                    'xls': 'application/vnd.ms-excel', 'docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
                    'doc': 'application/msword', 'png': 'image/png', 'jpg': 'image/jpeg', 'jpeg': 'image/jpeg',
                    'txt': 'text/plain', 'csv': 'text/csv'},
}
EQUIPMENT_CATEGORY_FILE_MAX_BYTES = 100_000_000
EQUIPMENT_CATEGORY_FILE_MAX_COUNT = 20
EQUIPMENT_CATEGORY_FILE_MAX_TOTAL_BYTES = 200_000_000


def find_equipment_category_document(db: Session, category: str, document_type: str, file_id: int | None = None, legacy: bool = False):
    if legacy:
        return db.query(EquipmentCategoryDocument).filter(
            func.lower(EquipmentCategoryDocument.category) == category.strip().lower(),
            EquipmentCategoryDocument.document_type == document_type,
        ).first()
    query = db.query(EquipmentCategoryDocumentFile).filter(
        func.lower(EquipmentCategoryDocumentFile.category) == category.strip().lower(),
        EquipmentCategoryDocumentFile.document_type == document_type,
    )
    if file_id is not None:
        row = query.filter_by(id=file_id).first()
        if row:
            return row
        return None
    row = query.order_by(EquipmentCategoryDocumentFile.updated_at.desc(), EquipmentCategoryDocumentFile.id.desc()).first()
    if row:
        return row
    return db.query(EquipmentCategoryDocument).filter(
        func.lower(EquipmentCategoryDocument.category) == category.strip().lower(),
        EquipmentCategoryDocument.document_type == document_type,
    ).first()

@app.get('/equipment-category-documents')
def list_equipment_category_documents(category: str, db: Session = Depends(get_db), u=Depends(auth)):
    category = category.strip()
    rows = db.query(EquipmentCategoryDocumentFile).filter(func.lower(EquipmentCategoryDocumentFile.category) == category.lower()).order_by(EquipmentCategoryDocumentFile.updated_at.desc(), EquipmentCategoryDocumentFile.id.desc()).all()
    result = [{
        'file_id': row.id, 'category': row.category, 'document_type': row.document_type, 'filename': row.filename,
        'content_type': row.content_type, 'size': len(row.data or b''),
        'updated_at': row.updated_at.isoformat() if row.updated_at else None,
    } for row in rows]
    # Keep the files uploaded before multi-file publishing visible alongside new files.
    old_rows = db.query(EquipmentCategoryDocument).filter(func.lower(EquipmentCategoryDocument.category) == category.lower()).all()
    for row in old_rows:
        result.append({
            'file_id': None, 'category': row.category, 'document_type': row.document_type, 'filename': row.filename,
            'content_type': row.content_type, 'size': len(row.data or b''),
            'updated_at': row.updated_at.isoformat() if row.updated_at else None,
        })
    return result

@app.get('/equipment-category-documents/file')
def get_equipment_category_document(category: str, document_type: str, file_id: int | None = None, legacy: bool = False, db: Session = Depends(get_db), u=Depends(auth)):
    if document_type not in EQUIPMENT_CATEGORY_FILE_TYPES:
        raise HTTPException(404, 'Document not found')
    row = find_equipment_category_document(db, category, document_type, file_id, legacy)
    if not row:
        raise HTTPException(404, 'No file is published for this category.')
    safe_name = re.sub(r'[^A-Za-z0-9._-]', '_', Path(row.filename or 'document').name)
    encoded_name = quote(Path(row.filename or 'document').name, safe='')
    return Response(
        content=bytes(row.data),
        media_type=row.content_type or 'application/octet-stream',
        headers={'Content-Disposition': f'inline; filename="{safe_name}"; filename*=UTF-8\'\'{encoded_name}'},
    )

@app.get('/equipment-category-documents/pdf-info')
def equipment_category_pdf_info(category: str, document_type: str, file_id: int | None = None, legacy: bool = False, db: Session = Depends(get_db), u=Depends(auth)):
    pdfinfo = shutil.which('pdfinfo')
    if not pdfinfo:
        raise HTTPException(503, 'PDF preview is unavailable on this server.')
    row = find_equipment_category_document(db, category, document_type, file_id, legacy)
    if not row or Path(row.filename).suffix.lower() != '.pdf':
        raise HTTPException(404, 'No PDF is published for this category.')
    with tempfile.TemporaryDirectory(prefix='cmms-category-pdf-') as temp_dir:
        pdf_path = Path(temp_dir) / 'document.pdf'
        pdf_path.write_bytes(bytes(row.data))
        try:
            result = subprocess.run([pdfinfo, str(pdf_path)], capture_output=True, text=True, timeout=15, check=False)
        except (OSError, subprocess.TimeoutExpired):
            raise HTTPException(503, 'Could not prepare the PDF preview.') from None
    match = re.search(r'^Pages:\s+(\d+)\s*$', result.stdout, re.M)
    if result.returncode != 0 or not match:
        raise HTTPException(422, 'The uploaded PDF could not be read.')
    return {'filename': row.filename, 'category': row.category, 'pages': int(match.group(1))}

@app.get('/equipment-category-documents/pdf-page')
def equipment_category_pdf_page(category: str, document_type: str, page: int = 1, file_id: int | None = None, legacy: bool = False, db: Session = Depends(get_db), u=Depends(auth)):
    row = find_equipment_category_document(db, category, document_type, file_id, legacy)
    if not row or Path(row.filename).suffix.lower() != '.pdf':
        raise HTTPException(404, 'No PDF is published for this category.')
    pdfinfo = shutil.which('pdfinfo')
    pdftoppm = shutil.which('pdftoppm')
    if not pdfinfo or not pdftoppm:
        raise HTTPException(503, 'PDF preview is unavailable on this server.')
    with tempfile.TemporaryDirectory(prefix='cmms-category-pdf-') as temp_dir:
        pdf_path = Path(temp_dir) / 'document.pdf'
        output_path = Path(temp_dir) / 'page'
        pdf_path.write_bytes(bytes(row.data))
        try:
            info = subprocess.run([pdfinfo, str(pdf_path)], capture_output=True, text=True, timeout=15, check=False)
            match = re.search(r'^Pages:\s+(\d+)\s*$', info.stdout, re.M)
            if info.returncode != 0 or not match:
                raise HTTPException(422, 'The uploaded PDF could not be read.')
            total_pages = int(match.group(1))
            if page < 1 or page > total_pages:
                raise HTTPException(400, 'Page number is outside the PDF.')
            rendered = subprocess.run(
                [pdftoppm, '-f', str(page), '-l', str(page), '-scale-to', '1800', '-png', '-singlefile', str(pdf_path), str(output_path)],
                capture_output=True, timeout=25, check=False,
            )
        except (OSError, subprocess.TimeoutExpired):
            raise HTTPException(503, 'Could not render this PDF page.') from None
        if rendered.returncode != 0 or not output_path.with_suffix('.png').exists():
            raise HTTPException(422, 'Could not render this PDF page.')
        image = output_path.with_suffix('.png').read_bytes()
    return Response(content=image, media_type='image/png', headers={'Cache-Control': 'private, max-age=300'})

@app.get('/equipment-category-documents/preview')
def preview_equipment_category_document(category: str, document_type: str, file_id: int | None = None, legacy: bool = False, db: Session = Depends(get_db), u=Depends(auth)):
    row = find_equipment_category_document(db, category, document_type, file_id, legacy)
    if not row:
        raise HTTPException(404, 'No file is published for this category.')
    if Path(row.filename).suffix.lower() != '.xlsx':
        raise HTTPException(415, 'This file format cannot be previewed in the browser.')
    rows = _sop_xlsx_rows(bytes(row.data))
    preview = []
    for row_values in rows[:1200]:
        last = max(row_values, default=0)
        preview.append([row_values.get(index, '') for index in range(1, min(last, 40) + 1)])
    return {'filename': row.filename, 'rows': preview}

@app.post('/equipment-category-documents')
async def publish_equipment_category_document(
    category: str = Form(...),
    document_type: str = Form(...),
    files: list[UploadFile] = File(default=[]),
    file: UploadFile | None = File(default=None),
    db: Session = Depends(get_db),
    u=Depends(role(*ENGINEER)),
):
    category = category.strip()
    if document_type not in EQUIPMENT_CATEGORY_FILE_TYPES:
        raise HTTPException(400, 'Choose Manual or Spare parts.')
    canonical = db.query(Equipment.equipment_type).filter(
        func.lower(Equipment.equipment_type) == category.lower()
    ).order_by(Equipment.equipment_type).first()
    if not canonical:
        raise HTTPException(404, 'No equipment was found in this category.')
    category = (canonical[0] or '').strip()
    uploads = [item for item in files if item and item.filename] or ([file] if file and file.filename else [])
    if not uploads:
        raise HTTPException(400, 'Choose at least one file to upload.')
    if len(uploads) > EQUIPMENT_CATEGORY_FILE_MAX_COUNT:
        raise HTTPException(400, f'Upload up to {EQUIPMENT_CATEGORY_FILE_MAX_COUNT} files at once.')
    try:
        total_size = 0
        saved_files = []
        for upload in uploads:
            filename = Path(upload.filename or 'document').name or 'document'
            extension = Path(filename).suffix.lower().lstrip('.')
            allowed_type = EQUIPMENT_CATEGORY_FILE_TYPES[document_type].get(extension)
            if not allowed_type:
                raise HTTPException(400, f'{filename}: use PDF, Excel, Word, image, CSV, or text files.')
            raw = await upload.read(EQUIPMENT_CATEGORY_FILE_MAX_BYTES + 1)
            await upload.close()
            if not raw:
                raise HTTPException(400, f'{filename}: file is empty.')
            if len(raw) > EQUIPMENT_CATEGORY_FILE_MAX_BYTES:
                raise HTTPException(400, f'{filename}: each file must be 100 MB or smaller.')
            total_size += len(raw)
            if total_size > EQUIPMENT_CATEGORY_FILE_MAX_TOTAL_BYTES:
                raise HTTPException(400, 'The total upload size must be 200 MB or smaller.')
            content_type = allowed_type
            row = EquipmentCategoryDocumentFile(
                category=category, document_type=document_type, filename=filename[:255],
                content_type=content_type or 'application/octet-stream', data=raw,
            )
            db.add(row)
            saved_files.append({'filename': row.filename, 'size': len(raw)})
        audit(db, u, 'PUBLISH', 'EquipmentCategoryDocument', f'{category}:{document_type}',
              new={'files': saved_files, 'count': len(saved_files), 'size': total_size})
        db.commit()
    except Exception:
        db.rollback()
        raise
    return {'published': True, 'category': category, 'document_type': document_type, 'files': saved_files}

@app.post('/equipment/import-catalog')
def import_equipment_catalog_endpoint(
    update_existing: bool = True,
    db: Session = Depends(get_db),
    u=Depends(role(*ENGINEER)),
):
    """Load plants, lines, sections and equipment from Add Equipment.xlsx catalog."""
    from .equipment_catalog_import import import_equipment_catalog
    result = import_equipment_catalog(db, update_existing=update_existing)
    audit(
        db,
        u,
        'IMPORT',
        'Equipment',
        'add_equipment_catalog',
        new={
            'created': result.get('created'),
            'updated': result.get('updated'),
            'skipped': result.get('skipped'),
            'error_count': result.get('error_count'),
        },
    )
    db.commit()
    return result


@app.post('/equipment/upload-catalog-pdf')
@app.post('/equipment/upload-catalog')
async def upload_equipment_catalog_file(
    file: UploadFile = File(...),
    db: Session = Depends(get_db),
    u=Depends(role(*ENGINEER)),
):
    """Upload Add Equipment.xlsx (preferred) or PDF: add new machines; skip duplicates on plant+line."""
    from .equipment_catalog_import import import_equipment_file_bytes
    filename = (file.filename or '').strip()
    lower = filename.lower()
    if not (lower.endswith('.xlsx') or lower.endswith('.pdf')):
        raise HTTPException(400, 'Upload an Excel (.xlsx) file in the same form as Add Equipment.xlsx.')
    raw = await file.read()
    if not raw:
        raise HTTPException(400, 'Empty file')
    if len(raw) > 25 * 1024 * 1024:
        raise HTTPException(400, 'File is too large (max 25 MB).')
    try:
        # Do not update existing plant+line codes — only add missing equipment.
        result = import_equipment_file_bytes(db, raw, filename=filename, update_existing=False)
    except ValueError as exc:
        raise HTTPException(400, str(exc)) from exc
    except Exception as exc:
        try:
            db.rollback()
        except Exception:
            pass
        message = str(exc).strip() or 'Could not import the equipment file.'
        if 'uq_equipment_plant_line_code' in message or 'UniqueViolation' in message:
            raise HTTPException(
                409,
                'Some equipment codes already exist on the same plant and line. '
                'Those rows are skipped on import — try again after the latest update.',
            ) from exc
        raise HTTPException(500, message[:300]) from exc
    audit(
        db,
        u,
        'UPLOAD',
        'Equipment',
        filename or 'Add Equipment.xlsx',
        new={
            'rows': result.get('rows'),
            'created': result.get('created'),
            'skipped': result.get('skipped'),
            'updated': result.get('updated'),
            'error_count': result.get('error_count'),
            'rejected_count': result.get('rejected_count'),
            'source': result.get('source'),
        },
    )
    db.commit()
    return result

@app.get('/equipment/lookup')
def lookup_equipment(code: str, plant_id: str | None = None, line_id: str | None = None, db: Session = Depends(get_db), u=Depends(auth)):
    """Resolve a typed equipment code for the Daily Report form."""
    clean_code = code.strip()
    if not clean_code:
        raise HTTPException(400, 'Equipment code is required')
    matches = db.query(Equipment).filter(
        func.lower(Equipment.equipment_id) == clean_code.lower()
    ).order_by(Equipment.plant_id, Equipment.line_id).all()
    if plant_id:
        in_plant = [row for row in matches if row.plant_id == plant_id]
        if in_plant:
            matches = in_plant
    if line_id:
        on_line = [row for row in matches if row.line_id == line_id]
        if on_line:
            matches = on_line
    results = []
    for equipment in matches:
        plant = db.query(Plant).filter_by(plant_id=equipment.plant_id).first()
        line = db.query(PlantLine).filter_by(line_id=equipment.line_id).first()
        results.append({
            'equipment_id': equipment.equipment_id,
            'equipment_code': equipment.equipment_id,
            'equipment_name': equipment.name,
            'plant_id': equipment.plant_id,
            'plant_name': plant.name if plant else None,
            'line_id': equipment.line_id,
            'line_name': line.name if line else None,
            'line_number': line.line_number if line else None,
        })
    return {'matches': results}

STATUSES = {
    "Open",
    "In Progress",
    "Completed",
    "Cancelled",
    "Closed",
    "Overdue",
}
EQUIPMENT_STATUSES = {
    "Running",
    "Operational",
    "Under Maintenance",
    "Out of Service",
}
EQUIPMENT_CRITICALITY = {
    "Critical",
    "Very important",
    "Important",
}

def as_dict(obj):
    return {column.name: getattr(obj, column.name) for column in obj.__table__.columns}


def find_equipment(db: Session, equipment_id: str, plant_id: str | None = None, line_id: str | None = None) -> Equipment | None:
    """Resolve equipment by code; plant/line required when the same code exists on more than one machine."""
    code = (equipment_id or '').strip()
    if not code:
        return None
    q = db.query(Equipment).filter(func.lower(Equipment.equipment_id) == code.lower())
    if plant_id:
        q = q.filter(Equipment.plant_id == plant_id)
    if line_id:
        q = q.filter(Equipment.line_id == line_id)
    rows = q.all()
    if not rows:
        return None
    if len(rows) == 1:
        return rows[0]
    if plant_id and line_id:
        return None
    raise HTTPException(409, 'Equipment code exists on more than one plant/line; select plant and line')


@app.post('/equipment',response_model=EquipmentOut)
def create_equipment(data:EquipmentCreate,db:Session=Depends(get_db),u=Depends(role(*ENGINEER))):
    if not data.plant_id or not data.line_id:
        raise HTTPException(400, 'Select a plant and then a line number')
    active_plant_or_404(db, data.plant_id)
    if not db.query(PlantLine).filter_by(line_id=data.line_id, plant_id=data.plant_id).first():
        raise HTTPException(400, 'The line number does not belong to the selected plant')
    section = section_for_line(db, data.line_id, data.section_id)
    if data.criticality not in EQUIPMENT_CRITICALITY:
        raise HTTPException(400, 'Choose the equipment importance')
    if data.status not in EQUIPMENT_STATUSES: raise HTTPException(400,'Invalid equipment status')
    from .equipment_code_normalize import normalize_equipment_code
    code = normalize_equipment_code(data.equipment_id)
    if not code or not re.fullmatch(r'\d+(-\d+)*', code):
        raise HTTPException(400, 'Equipment code must be numbers only')
    if db.query(Equipment).filter_by(equipment_id=code, plant_id=data.plant_id, line_id=data.line_id).first():
        raise HTTPException(409, 'Equipment ID already exists on this plant and line')
    payload = data.model_dump()
    payload['equipment_id'] = code
    payload['section_id'] = section.section_id if section else None
    o=Equipment(**payload); db.add(o); audit(db,u,'CREATE','Equipment',code,new=payload); db.commit(); db.refresh(o); return o
@app.put('/equipment/{equipment_id}',response_model=EquipmentOut)
def update_equipment(equipment_id:str,data:EquipmentCreate,db:Session=Depends(get_db),u=Depends(role(*ENGINEER)),plant_id:str|None=None,line_id:str|None=None):
    o=find_equipment(db, equipment_id, plant_id or data.plant_id, line_id or data.line_id)
    if not o: raise HTTPException(404,'Equipment not found')
    if not data.plant_id or not data.line_id:
        raise HTTPException(400, 'Select a plant and then a line number')
    active_plant_or_404(db, data.plant_id)
    if not db.query(PlantLine).filter_by(line_id=data.line_id, plant_id=data.plant_id).first():
        raise HTTPException(400, 'The line number does not belong to the selected plant')
    if data.criticality not in EQUIPMENT_CRITICALITY:
        raise HTTPException(400, 'Choose the equipment importance')
    if data.status not in EQUIPMENT_STATUSES:
        raise HTTPException(400, 'Invalid equipment status')
    conflict = db.query(Equipment).filter(
        Equipment.equipment_id == equipment_id,
        Equipment.plant_id == data.plant_id,
        Equipment.line_id == data.line_id,
        Equipment.id != o.id,
    ).first()
    if conflict:
        raise HTTPException(409, 'Equipment ID already exists on this plant and line')
    payload = data.model_dump()
    payload['equipment_id'] = equipment_id
    section = section_for_line(db, data.line_id, payload.get('section_id'))
    payload['section_id'] = section.section_id if section else None
    old={k:getattr(o,k) for k in payload}
    for k,v in payload.items():
        if k!='equipment_id': setattr(o,k,v)
    audit(db,u,'UPDATE','Equipment',equipment_id,old=old,new=payload); db.commit(); db.refresh(o); return o

@app.put('/equipment/{equipment_id}/section', response_model=EquipmentOut)
def assign_equipment_section(equipment_id: str, data: EquipmentSectionUpdate, db: Session = Depends(get_db), u=Depends(role(*ENGINEER)), plant_id: str | None = None, line_id: str | None = None):
    equipment = find_equipment(db, equipment_id, plant_id, line_id)
    if not equipment:
        raise HTTPException(404, 'Equipment not found')
    if not equipment.line_id:
        raise HTTPException(400, 'Choose a line before assigning a section')
    section = section_for_line(db, equipment.line_id, data.section_id)
    old = equipment.section_id
    equipment.section_id = section.section_id if section else None
    audit(db, u, 'UPDATE', 'Equipment', equipment_id, old={'section_id': old}, new={'section_id': equipment.section_id})
    db.commit()
    db.refresh(equipment)
    return equipment

@app.put('/equipment/{equipment_id}/log-facts', response_model=EquipmentOut)
def update_equipment_log_facts(equipment_id: str, data: EquipmentLogFacts, db: Session = Depends(get_db), u=Depends(role(*ENGINEER)), plant_id: str | None = None, line_id: str | None = None):
    equipment = find_equipment(db, equipment_id, plant_id, line_id)
    if not equipment:
        raise HTTPException(404, 'Equipment not found')
    manufacturer = (data.manufacturer or '').strip()[:100] or None
    old = {'manufacturer': equipment.manufacturer, 'commissioning_date': equipment.commissioning_date}
    equipment.manufacturer = manufacturer
    equipment.commissioning_date = data.commissioning_date
    audit(db, u, 'UPDATE', 'Equipment', equipment_id, old=old, new={'manufacturer': manufacturer, 'commissioning_date': data.commissioning_date})
    db.commit()
    db.refresh(equipment)
    return equipment

@app.get('/equipment/{equipment_id}/motor-history')
def equipment_motor_history_route(equipment_id: str, db: Session = Depends(get_db), u=Depends(auth), plant_id: str | None = None, line_id: str | None = None):
    equipment = find_equipment(db, equipment_id, plant_id, line_id)
    if not equipment:
        raise HTTPException(404, 'Equipment not found')
    return equipment_motor_history(db, equipment)

@app.put('/equipment/{equipment_id}/temp-limit')
def update_equipment_temp_limit(equipment_id: str, data: EquipmentTempLimit, db: Session = Depends(get_db), u=Depends(role(*ENGINEER)), plant_id: str | None = None, line_id: str | None = None):
    equipment = find_equipment(db, equipment_id, plant_id, line_id)
    if not equipment:
        raise HTTPException(404, 'Equipment not found')
    limit = None if data.temp_limit_c is None else round(float(data.temp_limit_c), 1)
    if limit is not None and (limit < 1 or limit > 400):
        raise HTTPException(400, 'Enter an allowed temperature between 1 and 400')
    old = equipment.temp_limit_c
    equipment.temp_limit_c = limit
    audit(db, u, 'UPDATE', 'Equipment', equipment_id, old={'temp_limit_c': old}, new={'temp_limit_c': limit})
    db.commit()
    return {'equipment_id': equipment.equipment_id, 'temp_limit_c': equipment.temp_limit_c}

def _clean_part_text(value, empty_message, limit):
    text = ' '.join((value or '').split())
    if not text or len(text) > limit or any(ord(ch) < 32 for ch in text):
        raise HTTPException(400, empty_message)
    return text

def _clean_stock(value):
    """Parse warehouse stock. 0 is a valid balance; only blank/None means no balance."""
    if value is None:
        return None
    if isinstance(value, str):
        text = value.strip().replace(',', '')
        if text == '':
            return None
        number = float(text)
    else:
        number = float(value)
    if number != number or number in (float('inf'), float('-inf')) or number < -1000000 or number > 1000000:
        raise HTTPException(400, 'Enter a warehouse balance')
    return round(number, 3)

def _clean_critical(value):
    number = _clean_stock(value)
    if number is not None and number < 0:
        raise HTTPException(400, 'Enter a critical balance')
    return number

def _balance_text(value):
    return f'{round(float(value), 3):.3f}'.rstrip('0').rstrip('.') or '0'

def _stock_is_critical(part):
    if part.stock_qty is None or part.critical_qty is None:
        return False
    return float(part.stock_qty) <= float(part.critical_qty)

def watch_critical_stock(db, parts):
    """Tell maintenance engineers when a part reaches its critical balance."""
    fresh = []
    seen = set()
    engineers = None
    for part in parts or []:
        if part is None or not part.part_id or part.part_id in seen:
            continue
        seen.add(part.part_id)
        # Parts without a critical level are ignored (bulk PDF import must stay fast).
        if part.critical_qty is None:
            continue
        if not _stock_is_critical(part):
            db.query(PushDelivery).filter_by(kind='critical_stock', ref=part.part_id).delete(synchronize_session=False)
            continue
        if db.query(PushDelivery).filter_by(kind='critical_stock', ref=part.part_id).first():
            continue
        if engineers is None:
            engineers = db.query(User).filter(
                User.role.in_(tuple(ENGINEER)),
                User.is_active == True,
            ).all()
        if not engineers:
            continue
        unit = part.unit or 'pcs'
        message = (
            f'{part.part_number} — {part.name}. '
            f'Balance {_balance_text(part.stock_qty)} {unit}, critical level {_balance_text(part.critical_qty)} {unit}.'
        )
        for engineer in engineers:
            notify(db, engineer.id, 'Critical spare balance', message, 'critical_stock', part.part_id)
            db.add(PushDelivery(user_id=engineer.id, kind='critical_stock', ref=part.part_id))
        fresh.append(part.part_id)
    if fresh:
        db.flush()
        pending = db.info.setdefault('critical_push_ids', [])
        for part_id in fresh:
            if part_id not in pending:
                pending.append(part_id)
    return fresh

def schedule_engineer_push(db, *, kind: str, ref: str, title: str, body: str, url: str):
    """Queue a phone notice for engineers after this request commits."""
    clean_kind = (kind or '').strip()[:40]
    clean_ref = str(ref or '').strip()[:120]
    if not clean_kind or not clean_ref:
        return
    pending = db.info.setdefault('engineer_push_events', [])
    if any(item.get('kind') == clean_kind and item.get('ref') == clean_ref for item in pending):
        return
    pending.append({
        'kind': clean_kind,
        'ref': clean_ref,
        'title': (title or 'RAYAN CMMS')[:120],
        'body': (body or '')[:240],
        'url': (url or '/index.html')[:200],
    })


@event.listens_for(Session, 'after_commit')
def _send_critical_stock_pushes(session):
    part_ids = session.info.pop('critical_push_ids', None)
    if part_ids:
        queue_critical_stock_pushes(part_ids)
    events = session.info.pop('engineer_push_events', None)
    if events:
        queue_engineer_pushes(events)

@event.listens_for(Session, 'after_rollback')
def _drop_critical_stock_pushes(session):
    session.info.pop('critical_push_ids', None)
    session.info.pop('engineer_push_events', None)

def _clean_part_equipment(db, equipment_ids):
    chosen = []
    for raw in equipment_ids or []:
        code = (raw or '').strip()
        if not code or code in chosen:
            continue
        if not db.query(Equipment).filter_by(equipment_id=code).first():
            raise HTTPException(400, 'Equipment not found')
        chosen.append(code)
    if not chosen:
        raise HTTPException(400, 'Choose the equipment for this part')
    return chosen

def _next_part_id(db):
    numbers = []
    for (value,) in db.query(SparePart.part_id).all():
        if value and value.startswith('SP-') and value[3:].isdigit():
            numbers.append(int(value[3:]))
    return f'SP-{(max(numbers) if numbers else 0) + 1:05d}'

def spare_part_payload(db, part):
    links = db.query(SparePartEquipment).filter_by(part_id=part.part_id).all()
    equipment = []
    for link in links:
        row = db.query(Equipment).filter_by(equipment_id=link.equipment_id).first()
        equipment.append({'equipment_id': link.equipment_id, 'name': row.name if row else ''})
    equipment.sort(key=lambda item: item['equipment_id'])
    return {
        'part_id': part.part_id,
        'part_number': part.part_number,
        'name': part.name,
        'stock_qty': part.stock_qty,
        'critical_qty': part.critical_qty,
        'shelf': part.shelf,
        'column_code': part.column_code,
        'unit': part.unit or 'pcs',
        'notes': part.notes or '',
        'equipment': equipment,
    }

def _replace_part_links(db, part_id, equipment_ids):
    db.query(SparePartEquipment).filter_by(part_id=part_id).delete(synchronize_session=False)
    for equipment_id in equipment_ids:
        db.add(SparePartEquipment(part_id=part_id, equipment_id=equipment_id))

def spare_quantities(text):
    totals = {}
    for raw in (text or '').splitlines():
        pieces = [part.strip() for part in raw.split('|')]
        if len(pieces) < 3:
            continue
        if not pieces[1].lower().startswith('no:') or not pieces[2].lower().startswith('qty:'):
            continue
        name = '' if pieces[0].lower() == 'part' else pieces[0]
        number = pieces[1][3:].strip()
        if number in ('', '—', '-'):
            number = ''
        qty_text = pieces[2][4:].strip().replace(',', '.')
        if qty_text in ('', '—', '-'):
            continue
        try:
            qty = float(qty_text.split()[0])
        except (ValueError, IndexError):
            continue
        if qty <= 0:
            continue
        key = ('no', number.lower()) if number else ('name', name.lower())
        if not key[1]:
            continue
        totals[key] = totals.get(key, 0) + qty
    return totals

def spare_text_from_items(items):
    texts = []
    for item in items or []:
        text = (getattr(item, 'spare_parts', None) or '').strip()
        if text and text not in texts:
            texts.append(text)
    if not texts:
        return ''
    return max(texts, key=len)

def apply_spare_stock(db, before_text, after_text):
    """Reduce a part's warehouse balance by the quantity written on a daily report.

    The same spare-part text is stored on every activity row, so the report is
    counted once. A part with no warehouse balance is left unchanged.
    """
    before = spare_quantities(before_text)
    after = spare_quantities(after_text)
    if before == after:
        return
    parts = db.query(SparePart).all()
    by_number = {(part.part_number or '').strip().lower(): part for part in parts}
    by_name = {}
    for part in parts:
        by_name.setdefault((part.name or '').strip().lower(), []).append(part)
    changed = []
    for key in set(before) | set(after):
        delta = after.get(key, 0) - before.get(key, 0)
        if not delta:
            continue
        if key[0] == 'no':
            part = by_number.get(key[1])
        else:
            found = by_name.get(key[1]) or []
            part = found[0] if len(found) == 1 else None
        if part is None or part.stock_qty is None:
            continue
        part.stock_qty = round(float(part.stock_qty) - delta, 3)
        changed.append(part)
    if changed:
        watch_critical_stock(db, changed)

def spare_parts_order_payload(order: SparePartsOrder, user_names=None, change_history=None):
    def item_payload(row):
        return {
            'id': row.id,
            'sequence': row.sequence,
            'description': row.description,
            'position': row.position,
            'material_number': row.material_number,
            'barcode': row.barcode,
            'quantity': row.quantity,
            'image_available': bool(row.image_data),
            'image_filename': row.image_filename,
        }

    machines = [
        {
            'id': machine.id,
            'sequence': machine.sequence,
            'machine': machine.machine,
            'serial_number': machine.serial_number,
            'items': [item_payload(row) for row in machine.items],
        }
        for machine in order.machines
    ]
    if not machines and order.items:
        machines = [{
            'id': None,
            'sequence': 1,
            'machine': order.machine,
            'serial_number': order.serial_number,
            'items': [item_payload(row) for row in order.items],
        }]
    return {
        'order_id': order.order_id,
        'order_name': order.order_name,
        'machine': ', '.join(machine['machine'] for machine in machines if machine['machine']),
        'serial_number': ', '.join(machine['serial_number'] for machine in machines if machine['serial_number']),
        'status': order.status,
        'created_by': (user_names or {}).get(order.created_by, order.created_by),
        'last_modified_by': (change_history or [])[-1]['changed_by'] if change_history else (user_names or {}).get(order.created_by, order.created_by),
        'created_at': order.created_at,
        'change_history': change_history or [],
        'machines': machines,
        'items': [item for machine in machines for item in machine['items']],
    }


def validate_spare_order_barcodes(machines):
    """Reject a barcode reused by two item rows in one spare-parts order."""
    seen = {}
    for machine_index, machine in enumerate(machines, start=1):
        for item_index, item in enumerate(machine.items, start=1):
            barcode = (item.barcode or '').strip()
            if not barcode:
                continue
            first = seen.get(barcode.casefold())
            if first:
                raise HTTPException(
                    400,
                    f'Duplicate barcode "{barcode}" at machine {machine_index}, '
                    f'item {item_index}; first used at machine {first[0]}, item {first[1]}.',
                )
            seen[barcode.casefold()] = (machine_index, item_index)


@app.get('/spare-parts-orders')
def list_spare_parts_orders(db: Session = Depends(get_db), u=Depends(role(*ENGINEER))):
    rows = db.query(SparePartsOrder).order_by(SparePartsOrder.created_at.desc(), SparePartsOrder.id.desc()).all()
    user_names = {username: (full_name or username) for username, full_name in db.query(User.username, User.full_name).all()}
    order_ids = [row.order_id for row in rows]
    history = {}
    if order_ids:
        updates = db.query(AuditTrail).filter(
            AuditTrail.entity == 'SparePartsOrder',
            AuditTrail.action == 'UPDATE',
            AuditTrail.entity_id.in_(order_ids),
        ).order_by(AuditTrail.created_at.asc(), AuditTrail.id.asc()).all()
        for row in updates:
            history.setdefault(row.entity_id, []).append({
                'changed_at': row.created_at,
                'changed_by': user_names.get(row.username, row.username or 'SYSTEM'),
            })
    return [spare_parts_order_payload(row, user_names, history.get(row.order_id, [])) for row in rows]


@app.get('/spare-parts-orders/{order_id}')
def get_spare_parts_order(order_id: str, db: Session = Depends(get_db), u=Depends(role(*ENGINEER))):
    order = db.query(SparePartsOrder).filter_by(order_id=order_id).first()
    if not order:
        raise HTTPException(404, 'Spare parts order not found')
    user = db.query(User).filter_by(username=order.created_by).first()
    user_names = {user.username: (user.full_name or user.username)} if user else {}
    updates = db.query(AuditTrail).filter_by(entity='SparePartsOrder', action='UPDATE', entity_id=order.order_id).order_by(AuditTrail.created_at.asc(), AuditTrail.id.asc()).all()
    history_users = {username: (full_name or username) for username, full_name in db.query(User.username, User.full_name).all()}
    history = [{'changed_at': row.created_at, 'changed_by': history_users.get(row.username, row.username or 'SYSTEM')} for row in updates]
    return spare_parts_order_payload(order, user_names, history)


@app.post('/spare-parts-orders')
def create_spare_parts_order(data: SparePartsOrderCreate, db: Session = Depends(get_db), u=Depends(role(*ENGINEER))):
    validate_spare_order_barcodes(data.machines)
    order_name = data.order_name.strip()
    if not order_name:
        raise HTTPException(400, 'Enter the order name')
    order = SparePartsOrder(
        order_id=f'SPO-{datetime.utcnow():%Y%m%d}-{secrets.token_hex(3).upper()}',
        order_name=order_name,
        machine='',
        serial_number='',
        status='Submitted',
        created_by=u.username,
    )
    db.add(order)
    total_image_bytes = 0
    item_count = 0
    for machine_index, machine_data in enumerate(data.machines, start=1):
        machine_name = machine_data.machine.strip()
        if not machine_name:
            raise HTTPException(400, 'Enter a machine for each group')
        machine = SparePartsOrderMachine(
            order_id=order.order_id,
            sequence=machine_index,
            machine=machine_name,
            serial_number=machine_data.serial_number.strip(),
        )
        db.add(machine)
        db.flush()
        for row in machine_data.items:
            image_data = None
            image_content_type = None
            if row.image_data:
                try:
                    header, encoded = row.image_data.split(',', 1)
                    image_content_type = header.removeprefix('data:').split(';', 1)[0].lower()
                    if image_content_type not in {'image/jpeg', 'image/png', 'image/webp'}:
                        raise ValueError('unsupported image type')
                    image_data = base64.b64decode(encoded, validate=True)
                except (ValueError, binascii.Error):
                    raise HTTPException(400, 'Use a PNG, JPG, or WEBP image for each item.')
                if len(image_data) > 4 * 1024 * 1024:
                    raise HTTPException(400, 'Each item image must be 4 MB or smaller.')
                total_image_bytes += len(image_data)
                if total_image_bytes > 12 * 1024 * 1024:
                    raise HTTPException(400, 'The combined item images must be 12 MB or smaller.')
            db.add(SparePartsOrderItem(
                order_id=order.order_id,
                machine_id=machine.id,
                sequence=row.sequence,
                description=row.description.strip(),
                position=(row.position or '').strip() or None,
                material_number=(row.material_number or '').strip() or None,
                barcode=(row.barcode or '').strip() or None,
                quantity=row.quantity,
                image_filename=(row.image_filename or '').strip() or None,
                image_content_type=image_content_type,
                image_data=image_data,
            ))
            item_count += 1
    audit(db, u, 'CREATE', 'SparePartsOrder', order.order_id, new={
        'order_name': order.order_name,
        'machines': len(data.machines),
        'items': item_count,
    })
    db.commit()
    db.refresh(order)
    return spare_parts_order_payload(order, {u.username: (u.full_name or u.username)})


def spare_order_snapshot(order: SparePartsOrder):
    machines = [
        {
            'machine': machine.machine,
            'serial_number': machine.serial_number,
            'items': [
                {
                    'sequence': item.sequence,
                    'description': item.description,
                    'position': item.position,
                    'material_number': item.material_number,
                    'barcode': item.barcode,
                    'quantity': item.quantity,
                    'image_filename': item.image_filename,
                }
                for item in machine.items
            ],
        }
        for machine in order.machines
    ]
    if not machines and order.items:
        machines = [{
            'machine': order.machine,
            'serial_number': order.serial_number,
            'items': [
                {
                    'sequence': item.sequence,
                    'description': item.description,
                    'position': item.position,
                    'material_number': item.material_number,
                    'barcode': item.barcode,
                    'quantity': item.quantity,
                    'image_filename': item.image_filename,
                }
                for item in order.items
            ],
        }]
    return {
        'order_name': order.order_name,
        'machines': machines,
    }


def decode_spare_order_image(row, db, total_image_bytes):
    image_data = None
    image_content_type = None
    if row.image_data:
        try:
            header, encoded = row.image_data.split(',', 1)
            image_content_type = header.removeprefix('data:').split(';', 1)[0].lower()
            if image_content_type not in {'image/jpeg', 'image/png', 'image/webp'}:
                raise ValueError('unsupported image type')
            image_data = base64.b64decode(encoded, validate=True)
        except (ValueError, binascii.Error):
            raise HTTPException(400, 'Use a PNG, JPG, or WEBP image for each item.')
        if len(image_data) > 4 * 1024 * 1024:
            raise HTTPException(400, 'Each item image must be 4 MB or smaller.')
        total_image_bytes += len(image_data)
        if total_image_bytes > 12 * 1024 * 1024:
            raise HTTPException(400, 'The combined item images must be 12 MB or smaller.')
    return image_data, image_content_type, total_image_bytes


@app.put('/spare-parts-orders/{order_id}')
def update_spare_parts_order(order_id: str, data: SparePartsOrderUpdate, db: Session = Depends(get_db), u=Depends(role(*ENGINEER))):
    validate_spare_order_barcodes(data.machines)
    order = db.query(SparePartsOrder).filter_by(order_id=order_id).first()
    if not order:
        raise HTTPException(404, 'Spare parts order not found')
    old_snapshot = spare_order_snapshot(order)
    order.order_name = data.order_name.strip()
    if not order.order_name:
        raise HTTPException(400, 'Enter the order name')

    existing_machines = {machine.id: machine for machine in order.machines}
    existing_items = {item.id: item for item in order.items}
    kept_machine_ids = set()
    kept_item_ids = set()
    total_image_bytes = 0
    for machine_index, machine_data in enumerate(data.machines, start=1):
        machine_name = machine_data.machine.strip()
        if not machine_name:
            raise HTTPException(400, 'Enter a machine for each group')
        if machine_data.machine_id is not None:
            machine = existing_machines.get(machine_data.machine_id)
            if not machine:
                raise HTTPException(400, 'The selected machine does not belong to this order')
            machine.machine = machine_name
            machine.serial_number = machine_data.serial_number.strip()
            machine.sequence = machine_index
        else:
            machine = SparePartsOrderMachine(
                order_id=order.order_id,
                sequence=machine_index,
                machine=machine_name,
                serial_number=machine_data.serial_number.strip(),
            )
            db.add(machine)
            db.flush()
        kept_machine_ids.add(machine.id)
        for row in machine_data.items:
            image_data, image_content_type, total_image_bytes = decode_spare_order_image(row, db, total_image_bytes)
            if row.item_id is not None:
                item = existing_items.get(row.item_id)
                if not item or (item.machine_id != machine.id and not (item.machine_id is None and machine_data.machine_id is None)):
                    raise HTTPException(400, 'The selected item does not belong to this machine')
                item.machine_id = machine.id
                item.sequence = row.sequence
                item.description = row.description.strip()
                item.position = (row.position or '').strip() or None
                item.material_number = (row.material_number or '').strip() or None
                item.barcode = (row.barcode or '').strip() or None
                item.quantity = row.quantity
                if row.image_data:
                    item.image_data = image_data
                    item.image_content_type = image_content_type
                    item.image_filename = (row.image_filename or '').strip() or None
            else:
                db.add(SparePartsOrderItem(
                    order_id=order.order_id,
                    machine_id=machine.id,
                    sequence=row.sequence,
                    description=row.description.strip(),
                    position=(row.position or '').strip() or None,
                    material_number=(row.material_number or '').strip() or None,
                    barcode=(row.barcode or '').strip() or None,
                    quantity=row.quantity,
                    image_filename=(row.image_filename or '').strip() or None,
                    image_content_type=image_content_type,
                    image_data=image_data,
                ))
            if row.item_id is not None:
                kept_item_ids.add(row.item_id)

    for item_id, item in existing_items.items():
        if item_id not in kept_item_ids:
            db.delete(item)
    for machine_id, machine in existing_machines.items():
        if machine_id not in kept_machine_ids:
            db.delete(machine)

    new_snapshot = {
        'order_name': order.order_name,
        'machines': [
            {
                'machine': machine.machine.strip(),
                'serial_number': machine.serial_number.strip(),
                'items': [
                    {
                        'sequence': item.sequence,
                        'description': item.description.strip(),
                        'position': (item.position or '').strip() or None,
                        'material_number': (item.material_number or '').strip() or None,
                        'barcode': (item.barcode or '').strip() or None,
                        'quantity': item.quantity,
                        'image_filename': item.image_filename,
                    }
                    for item in machine_data.items
                ],
            }
            for machine_data in data.machines
        ],
    }
    if json.dumps(old_snapshot, sort_keys=True, default=str) != json.dumps(new_snapshot, sort_keys=True, default=str):
        audit(db, u, 'UPDATE', 'SparePartsOrder', order.order_id, old=old_snapshot, new=new_snapshot)
    db.commit()
    db.refresh(order)
    user_names = {username: (full_name or username) for username, full_name in db.query(User.username, User.full_name).all()}
    updates = db.query(AuditTrail).filter_by(entity='SparePartsOrder', action='UPDATE', entity_id=order.order_id).order_by(AuditTrail.created_at.asc(), AuditTrail.id.asc()).all()
    history = [{'changed_at': row.created_at, 'changed_by': user_names.get(row.username, row.username or 'SYSTEM')} for row in updates]
    return spare_parts_order_payload(order, user_names, history)


@app.get('/spare-parts-orders/{order_id}/items/{item_id}/image')
def get_spare_parts_order_image(order_id: str, item_id: int, db: Session = Depends(get_db), u=Depends(role(*ENGINEER))):
    item = db.query(SparePartsOrderItem).filter_by(order_id=order_id, id=item_id).first()
    if not item or not item.image_data:
        raise HTTPException(404, 'Order item image not found')
    return Response(
        content=item.image_data,
        media_type=item.image_content_type or 'application/octet-stream',
        headers={'Content-Disposition': f'inline; filename="{quote(item.image_filename or "item-image")}"'},
    )


@app.get('/spare-parts/catalog')
def spare_part_catalog(db: Session = Depends(get_db), u=Depends(auth)):
    links = {}
    for row in db.query(SparePartEquipment).all():
        links.setdefault(row.part_id, []).append(row.equipment_id)
    return [
        {
            'part_number': part.part_number,
            'name': part.name,
            'equipment_ids': links.get(part.part_id, []),
        }
        for part in db.query(SparePart).order_by(SparePart.part_number).all()
    ]

@app.get('/spare-parts')
def list_spare_parts(equipment_id: str | None = None, db: Session = Depends(get_db), u=Depends(auth)):
    technician_view = is_technician_account(u)
    if technician_view and not equipment_id:
        raise HTTPException(403, 'Technicians may view spare parts linked to one equipment item.')
    if not technician_view and u.role not in ENGINEER:
        raise HTTPException(403, 'Insufficient permission')
    parts = db.query(SparePart).order_by(SparePart.part_number).all()
    if equipment_id:
        if not db.query(Equipment).filter_by(equipment_id=equipment_id.strip()).first():
            raise HTTPException(404, 'Equipment not found')
        linked = {
            row.part_id
            for row in db.query(SparePartEquipment).filter_by(equipment_id=equipment_id.strip()).all()
        }
        parts = [part for part in parts if part.part_id in linked]
    # Catch already-critical parts (e.g. after import) and notify engineers once.
    if not technician_view and watch_critical_stock(db, parts):
        db.commit()
    result = [spare_part_payload(db, part) for part in parts]
    if technician_view:
        for part in result:
            part['equipment'] = [item for item in part['equipment'] if item['equipment_id'] == equipment_id]
    return result

@app.post('/spare-parts/import-mekanik')
def import_mekanik_spare_parts_endpoint(
    update_existing: bool = True,
    db: Session = Depends(get_db),
    u=Depends(role(*ENGINEER)),
):
    """Import / refresh Part No., Part name, and Stock from ميكانيك.pdf warehouse extract."""
    from .spare_parts_import import import_mekanik_spare_parts
    result = import_mekanik_spare_parts(db, update_existing=update_existing)
    audit(db, u, 'IMPORT', 'SparePart', 'mekanik', new=result)
    db.commit()
    return result


@app.post('/spare-parts/upload-stock-pdf')
async def upload_spare_stock_pdf(
    file: UploadFile = File(...),
    db: Session = Depends(get_db),
    u=Depends(role(*ENGINEER)),
):
    """Upload أرصدة المواد PDF (same form as ميكانيك.pdf): update stock, add new parts, link by Category."""
    from .spare_parts_import import import_mekanik_pdf_bytes
    filename = (file.filename or '').strip()
    if not filename.lower().endswith('.pdf'):
        raise HTTPException(400, 'Upload a PDF file in the same form as ميكانيك.pdf.')
    raw = await file.read()
    if not raw:
        raise HTTPException(400, 'Empty PDF file')
    if len(raw) > 25 * 1024 * 1024:
        raise HTTPException(400, 'PDF file is too large (max 25 MB).')
    try:
        result = import_mekanik_pdf_bytes(db, raw, filename=filename)
    except ValueError as exc:
        raise HTTPException(400, str(exc)) from exc
    except Exception as exc:
        try:
            db.rollback()
        except Exception:
            pass
        detail = str(exc).strip() or 'Could not import the stock PDF.'
        raise HTTPException(500, detail[:300]) from exc
    touched_ids = result.pop('touched_ids', []) or []
    try:
        if touched_ids:
            # Only parts that already have a critical level — avoids thousands of deletes after import.
            touched = (
                db.query(SparePart)
                .filter(SparePart.part_id.in_(touched_ids), SparePart.critical_qty.isnot(None))
                .all()
            )
            if touched:
                watch_critical_stock(db, touched)
        audit(db, u, 'UPLOAD', 'SparePart', filename or 'stock.pdf', new={
            'rows': result.get('rows'),
            'created': result.get('created'),
            'updated': result.get('updated'),
            'category_links': result.get('category_links'),
        })
        db.commit()
    except Exception:
        try:
            db.rollback()
        except Exception:
            pass
        # Stock rows were already committed inside the importer; return success counts.
    return result


@app.post('/spare-parts/link-by-category')
def link_spare_parts_by_category_endpoint(
    db: Session = Depends(get_db),
    u=Depends(role(*ENGINEER)),
):
    """Link spare parts to equipment when the part name contains the equipment Category."""
    from .spare_parts_import import link_spare_parts_by_category
    result = link_spare_parts_by_category(db)
    audit(db, u, 'LINK', 'SparePart', 'category', new=result)
    db.commit()
    return result


@app.post('/spare-parts')
def create_spare_part(data: SparePartIn, db: Session = Depends(get_db), u=Depends(role(*ENGINEER))):
    from .spare_parts_import import normalize_part_number
    number = normalize_part_number(_clean_part_text(data.part_number, 'Enter the part number', 100))
    if not number:
        raise HTTPException(400, 'Enter the part number')
    name = _clean_part_text(data.name, 'Enter the part name', 200)
    if db.query(SparePart).filter(func.lower(SparePart.part_number) == number.lower()).first():
        raise HTTPException(409, 'This part number is already in the store.')
    equipment_ids = _clean_part_equipment(db, data.equipment_ids)
    unit = (data.unit or '').strip()[:30] or 'pcs'
    part = SparePart(
        part_id=_next_part_id(db),
        part_number=number,
        name=name,
        stock_qty=_clean_stock(data.stock_qty),
        critical_qty=_clean_critical(data.critical_qty),
        shelf=(data.shelf or '').strip()[:40] or None,
        column_code=(data.column_code or '').strip()[:40] or None,
        unit=unit,
        notes=(data.notes or '').strip() or None,
    )
    db.add(part)
    db.flush()
    _replace_part_links(db, part.part_id, equipment_ids)
    watch_critical_stock(db, [part])
    audit(db, u, 'CREATE', 'SparePart', part.part_id, new={'part_number': number, 'stock_qty': part.stock_qty, 'critical_qty': part.critical_qty, 'equipment_ids': equipment_ids})
    db.commit()
    db.refresh(part)
    return spare_part_payload(db, part)

@app.put('/spare-parts/{part_id}')
def update_spare_part(part_id: str, data: SparePartIn, db: Session = Depends(get_db), u=Depends(role(*ENGINEER))):
    from .spare_parts_import import normalize_part_number
    part = db.query(SparePart).filter_by(part_id=part_id).first()
    if not part:
        raise HTTPException(404, 'Spare part not found')
    number = normalize_part_number(_clean_part_text(data.part_number, 'Enter the part number', 100))
    if not number:
        raise HTTPException(400, 'Enter the part number')
    name = _clean_part_text(data.name, 'Enter the part name', 200)
    taken = db.query(SparePart).filter(func.lower(SparePart.part_number) == number.lower(), SparePart.part_id != part.part_id).first()
    if taken:
        raise HTTPException(409, 'This part number is already in the store.')
    equipment_ids = _clean_part_equipment(db, data.equipment_ids)
    part.part_number = number
    part.name = name
    part.stock_qty = _clean_stock(data.stock_qty)
    part.critical_qty = _clean_critical(data.critical_qty)
    part.shelf = (data.shelf or '').strip()[:40] or None
    part.column_code = (data.column_code or '').strip()[:40] or None
    part.unit = (data.unit or '').strip()[:30] or 'pcs'
    part.notes = (data.notes or '').strip() or None
    _replace_part_links(db, part.part_id, equipment_ids)
    watch_critical_stock(db, [part])
    audit(db, u, 'UPDATE', 'SparePart', part.part_id, new={'part_number': number, 'stock_qty': part.stock_qty, 'critical_qty': part.critical_qty, 'equipment_ids': equipment_ids})
    db.commit()
    db.refresh(part)
    return spare_part_payload(db, part)

@app.delete('/spare-parts/{part_id}')
def delete_spare_part(part_id: str, db: Session = Depends(get_db), u=Depends(role(*ENGINEER))):
    part = db.query(SparePart).filter_by(part_id=part_id).first()
    if not part:
        raise HTTPException(404, 'Spare part not found')
    db.query(SparePartEquipment).filter_by(part_id=part.part_id).delete(synchronize_session=False)
    db.query(PushDelivery).filter_by(kind='critical_stock', ref=part.part_id).delete(synchronize_session=False)
    db.query(Notification).filter_by(kind='critical_stock', related_id=part.part_id).delete(synchronize_session=False)
    db.delete(part)
    audit(db, u, 'DELETE', 'SparePart', part_id)
    db.commit()
    return {'ok': True}

@app.get('/pending-equipment')
def pending_equipment(db: Session = Depends(get_db), u=Depends(auth)):
    if u.role not in ENGINEER and u.role != 'LUBRICATION_TECHNICIAN':
        raise HTTPException(403, 'Insufficient permission')
    rows = db.query(PendingEquipment).filter_by(status='Pending').order_by(PendingEquipment.id.desc()).all()
    return [as_dict(row) for row in rows]

@app.post('/pending-equipment/{item_id}/approve')
def approve_pending_equipment(item_id: int, plant_id: str | None = None, line_id: str | None = None, name: str | None = None, section_id: str | None = None, criticality: str | None = None, db: Session = Depends(get_db), u=Depends(role(*ENGINEER))):
    row = db.get(PendingEquipment, item_id)
    if not row or row.status != 'Pending':
        raise HTTPException(404, 'Pending equipment was not found')
    if db.query(Equipment).filter(func.lower(Equipment.equipment_id) == row.equipment_code.lower()).first():
        raise HTTPException(409, 'This equipment code is already registered')
    if name and name.strip():
        row.equipment_name = name.strip()[:150]
    if not (row.equipment_name or '').strip():
        raise HTTPException(400, 'Enter the equipment name before approving it.')
    if plant_id:
        row.plant_id = plant_id.strip()
    if line_id:
        row.line_id = line_id.strip()
    line = None
    if row.line_id:
        line = db.query(PlantLine).filter_by(line_id=row.line_id, plant_id=row.plant_id).first()
    if line is None and row.plant_id and row.line_number:
        line = db.query(PlantLine).filter_by(plant_id=row.plant_id, line_number=str(row.line_number).strip()).first()
    if line is not None:
        row.line_id = line.line_id
        row.line_number = str(line.line_number) if line.line_number is not None else row.line_number
    if not row.plant_id or line is None:
        raise HTTPException(400, 'Select a plant and a line before approving this equipment.')
    active_plant_or_404(db, row.plant_id)
    section = section_for_line(db, line.line_id, section_id)
    level = (criticality or '').strip() or 'Important'
    if level not in EQUIPMENT_CRITICALITY:
        raise HTTPException(400, 'Choose the equipment importance')
    equipment = Equipment(
        equipment_id=row.equipment_code,
        name=row.equipment_name,
        equipment_type='Reported',
        plant_id=row.plant_id,
        line_id=line.line_id,
        section_id=section.section_id if section else None,
        status='Running',
        criticality=level,
    )
    db.add(equipment)
    row.status = 'Approved'
    row.line_id = line.line_id
    audit(db, u, 'APPROVE', 'PendingEquipment', row.equipment_code, new=as_dict(row))
    db.commit()
    return as_dict(equipment)

@app.post('/pending-equipment/{item_id}/reject')
def reject_pending_equipment(item_id: int, db: Session = Depends(get_db), u=Depends(role(*ENGINEER))):
    row = db.get(PendingEquipment, item_id)
    if not row or row.status != 'Pending':
        raise HTTPException(404, 'Pending equipment was not found')
    row.status = 'Rejected'
    audit(db, u, 'REJECT', 'PendingEquipment', row.equipment_code, new={'status': 'Rejected'})
    db.commit()
    return as_dict(row)

@app.get('/components',response_model=list[ComponentOut])
def components(equipment_id:str|None=None,db:Session=Depends(get_db),u=Depends(auth)):
    q=db.query(Component)
    if equipment_id:q=q.filter(Component.equipment_id==equipment_id)
    return q.order_by(Component.component_id).all()
@app.post('/components',response_model=ComponentOut)
def create_component(data:ComponentCreate,db:Session=Depends(get_db),u=Depends(role(*ENGINEER))):
    if not db.query(Equipment).filter_by(equipment_id=data.equipment_id).first(): raise HTTPException(404,'Equipment not found')
    n=db.query(Component).filter(Component.equipment_id==data.equipment_id).count()+1
    cid=f'{data.equipment_id}-C{n:03d}'
    while db.query(Component).filter_by(component_id=cid).first(): n+=1; cid=f'{data.equipment_id}-C{n:03d}'
    o=Component(component_id=cid,**data.model_dump()); db.add(o); audit(db,u,'CREATE','Component',cid,new=data.model_dump()); db.commit(); db.refresh(o); return o

def technician_out(db: Session, row: Technician) -> dict:
    return {
        'id': row.id,
        'technician_id': row.technician_id,
        'name': row.name,
        'department': row.department,
        'skill_level': row.skill_level,
        'shift': row.shift,
        'status': row.status,
        'plant_ids': technician_plant_ids(db, row.technician_id),
    }


@app.get('/technicians',response_model=list[TechnicianOut])
def technicians(db:Session=Depends(get_db),u=Depends(auth)):
    rows = db.query(Technician).order_by(Technician.name).all()
    return [technician_out(db, row) for row in rows]


def normalize_schedule_week_start(value: date) -> date:
    return value - timedelta(days=(value.weekday() - 5) % 7)


@app.get('/work-schedule')
def get_work_schedule(week_start: date, plant_id: str | None = None, db: Session = Depends(get_db), u=Depends(auth)):
    week_start = normalize_schedule_week_start(week_start)
    week_end = week_start + timedelta(days=6)
    query = db.query(WorkSchedule).filter(
        WorkSchedule.work_date >= week_start,
        WorkSchedule.work_date < week_end,
    )
    if plant_id:
        query = query.filter(WorkSchedule.plant_id == plant_id)
    if is_technician_account(u):
        if not u.technician_id:
            raise HTTPException(403, 'This account is not linked to a technician')
        query = query.filter(WorkSchedule.technician_id == u.technician_id)
    elif u.role not in ENGINEER:
        raise HTTPException(403, 'Insufficient permission')
    return [
        {'technician_id': row.technician_id, 'plant_id': row.plant_id, 'work_date': row.work_date.isoformat(), 'shift': row.shift}
        for row in query.order_by(WorkSchedule.work_date, WorkSchedule.technician_id).all()
    ]


DEFAULT_WORK_SHIFT_TIMES = {
    'Morning': ('07:00', '15:00'),
    'Evening': ('15:00', '23:00'),
    'Night': ('23:00', '07:00'),
    'Morning12': ('07:00', '19:00'),
    'Night12': ('19:00', '07:00'),
}


def work_shift_times_payload(db: Session, week_start: date, plant_id: str) -> dict:
    rows = db.query(WorkShiftTime).filter_by(plant_id=plant_id).order_by(WorkShiftTime.updated_at.desc(), WorkShiftTime.id.desc()).all()
    saved = {}
    for row in rows:
        saved.setdefault(row.shift, row)
    result = {}
    for shift, (default_start, default_end) in DEFAULT_WORK_SHIFT_TIMES.items():
        row = saved.get(shift)
        start = row.start_time.strftime('%H:%M') if row else default_start
        end = row.end_time.strftime('%H:%M') if row else default_end
        start_minutes = int(start[:2]) * 60 + int(start[3:])
        end_minutes = int(end[:2]) * 60 + int(end[3:])
        duration = (end_minutes - start_minutes) % (24 * 60)
        result[shift] = {'start': start, 'end': end, 'duration_hours': round(duration / 60, 2)}
    return result


@app.get('/work-schedule/shift-times')
def get_work_shift_times(week_start: date, plant_id: str, db: Session = Depends(get_db), u=Depends(auth)):
    normalized_week = normalize_schedule_week_start(week_start)
    if not db.query(Plant).filter_by(plant_id=plant_id).first():
        raise HTTPException(404, 'Plant not found')
    if is_technician_account(u):
        if not u.technician_id:
            raise HTTPException(403, 'This account is not linked to a technician')
    elif u.role not in ENGINEER:
        raise HTTPException(403, 'Insufficient permission')
    return {'week_start': normalized_week.isoformat(), 'plant_id': plant_id, 'shifts': work_shift_times_payload(db, normalized_week, plant_id)}


@app.put('/work-schedule/shift-times')
def save_work_shift_times(data: dict, db: Session = Depends(get_db), u=Depends(role(*ENGINEER))):
    try:
        week_start = normalize_schedule_week_start(date.fromisoformat(str(data.get('week_start', ''))))
    except ValueError:
        raise HTTPException(400, 'Select a valid schedule week')
    plant_id = str(data.get('plant_id') or '').strip()
    if not plant_id or not db.query(Plant).filter_by(plant_id=plant_id, active=True).first():
        raise HTTPException(404, 'Active plant not found')
    submitted = data.get('shifts') or {}
    if set(submitted) != set(DEFAULT_WORK_SHIFT_TIMES):
        raise HTTPException(400, 'Enter start and end times for all five shifts')
    parsed = {}
    for shift in DEFAULT_WORK_SHIFT_TIMES:
        values = submitted.get(shift) or {}
        try:
            start = datetime.strptime(str(values.get('start', '')), '%H:%M').time()
            end = datetime.strptime(str(values.get('end', '')), '%H:%M').time()
        except ValueError:
            raise HTTPException(400, 'Enter valid 24-hour start and end times')
        if start == end:
            raise HTTPException(400, 'A shift cannot have the same start and end time')
        parsed[shift] = (start, end)
    # Shift hours are optional plant settings. Keep the last choice active until the engineer changes it.
    db.query(WorkShiftTime).filter_by(plant_id=plant_id).delete(synchronize_session=False)
    for shift, (start, end) in parsed.items():
        db.add(WorkShiftTime(plant_id=plant_id, week_start=week_start, shift=shift, start_time=start, end_time=end, updated_by=u.id))
    audit(db, u, 'UPDATE', 'WorkShiftTime', plant_id, new={key: (value[0].strftime('%H:%M'), value[1].strftime('%H:%M')) for key, value in parsed.items()})
    db.commit()
    return {'ok': True, 'week_start': week_start.isoformat(), 'plant_id': plant_id, 'shifts': work_shift_times_payload(db, week_start, plant_id)}


@app.put('/work-schedule')
def save_work_schedule(data: WorkScheduleWeekIn, db: Session = Depends(get_db), u=Depends(role(*ENGINEER))):
    week_start = normalize_schedule_week_start(data.week_start)
    week_end = week_start + timedelta(days=6)
    plant_id = (data.plant_id or '').strip() or None
    if plant_id and not db.query(Plant).filter_by(plant_id=plant_id, active=True).first():
        raise HTTPException(404, 'Active plant not found')
    entries = []
    weekly_assignments = {}
    valid_shifts = {
        'Morning', 'Evening', 'Night', 'Off',
        'Morning (07:00 - 15:00)',
        'Evening (15:00 - 23:00)',
        'Night (23:00 - 07:00)',
        'Morning 12h (07:00 - 19:00)',
        'Night 12h (19:00 - 07:00)',
    }
    for item in data.entries:
        technician_id = item.technician_id.strip()
        if item.work_date < week_start or item.work_date >= week_end:
            raise HTTPException(400, 'Schedule assignments must belong to the selected seven-day week')
        if item.shift not in valid_shifts:
            raise HTTPException(400, 'Invalid shift')
        if not db.query(Technician).filter_by(technician_id=technician_id).first():
            raise HTTPException(404, f'Technician not found: {technician_id}')
        if plant_id:
            allowed_plants = technician_allowed_plants(db, technician_id)
            if allowed_plants is not None and plant_id not in allowed_plants:
                raise HTTPException(400, f'Technician {technician_id} is not assigned to this plant')
        existing_shift = weekly_assignments.get(technician_id)
        if existing_shift and existing_shift != item.shift:
            raise HTTPException(400, 'A technician can only be assigned to one shift per week')
        if existing_shift:
            continue
        weekly_assignments[technician_id] = item.shift
    if weekly_assignments:
        if plant_id:
            db.query(WorkSchedule).filter(
                WorkSchedule.work_date >= week_start,
                WorkSchedule.work_date < week_end,
                WorkSchedule.technician_id.in_(weekly_assignments.keys()),
                WorkSchedule.plant_id.is_(None),
            ).delete(synchronize_session=False)
    for technician_id, shift in weekly_assignments.items():
        for day_offset in range(6):
            entries.append(WorkSchedule(
                technician_id=technician_id,
                plant_id=plant_id,
                work_date=week_start + timedelta(days=day_offset),
                shift=shift,
                updated_by=u.id,
            ))
    schedule_to_replace = db.query(WorkSchedule).filter(
        WorkSchedule.work_date >= week_start,
        WorkSchedule.work_date <= week_end,
    )
    schedule_to_replace = schedule_to_replace.filter(
        WorkSchedule.plant_id == plant_id if plant_id else WorkSchedule.plant_id.is_(None),
    )
    schedule_to_replace.delete(synchronize_session=False)
    db.add_all(entries)
    audit(db, u, 'UPDATE', 'WorkSchedule', week_start.isoformat(), new={'entries': len(entries)})
    db.commit()
    return {'ok': True, 'week_start': week_start.isoformat(), 'plant_id': plant_id, 'entries': len(entries)}


@app.post('/technicians',response_model=TechnicianOut)
def create_technician(data:TechnicianCreate,db:Session=Depends(get_db),u=Depends(role(*ENGINEER))):
    o=Technician(**data.model_dump()); db.add(o); audit(db,u,'CREATE','Technician',data.technician_id,new=data.model_dump()); db.commit(); db.refresh(o); return technician_out(db, o)


@app.get('/plants/{plant_id}/technicians')
def plant_technicians(plant_id: str, db: Session = Depends(get_db), u=Depends(auth)):
    if not db.query(Plant).filter_by(plant_id=plant_id).first():
        raise HTTPException(404, 'Plant not found')
    if not ensure_technician_plants_table():
        return {'plant_id': plant_id, 'technician_ids': []}
    ids = [
        row.technician_id
        for row in db.query(TechnicianPlant)
        .filter(TechnicianPlant.plant_id == plant_id)
        .order_by(TechnicianPlant.technician_id)
        .all()
    ]
    return {'plant_id': plant_id, 'technician_ids': ids}


@app.put('/plants/{plant_id}/technicians')
def set_plant_technicians(plant_id: str, data: PlantTechniciansIn, db: Session = Depends(get_db), u=Depends(role(*ENGINEER))):
    if not db.query(Plant).filter_by(plant_id=plant_id).first():
        raise HTTPException(404, 'Plant not found')
    if not ensure_technician_plants_table():
        raise HTTPException(500, 'Plant access table could not be created')
    wanted = []
    seen = set()
    for raw in data.technician_ids or []:
        tid = str(raw or '').strip()
        if not tid or tid in seen:
            continue
        if not db.query(Technician).filter_by(technician_id=tid).first():
            raise HTTPException(404, f'Technician not found: {tid}')
        seen.add(tid)
        wanted.append(tid)
    existing = {
        row.technician_id
        for row in db.query(TechnicianPlant).filter(TechnicianPlant.plant_id == plant_id).all()
    }
    wanted_set = set(wanted)
    for tid in existing - wanted_set:
        db.query(TechnicianPlant).filter_by(plant_id=plant_id, technician_id=tid).delete()
    for tid in wanted_set - existing:
        db.add(TechnicianPlant(technician_id=tid, plant_id=plant_id))
    audit(db, u, 'UPDATE', 'PlantTechnicians', plant_id, new={'technician_ids': wanted})
    db.commit()
    return {'plant_id': plant_id, 'technician_ids': wanted}

@app.get('/pm',response_model=list[PMOut])
def pm_list(equipment_id:str|None=None,db:Session=Depends(get_db),u=Depends(auth)):
    q=db.query(PMPlan)
    if equipment_id:q=q.filter(PMPlan.equipment_id==equipment_id)
    return q.order_by(PMPlan.next_due_date).all()
@app.post('/pm',response_model=PMOut)
def create_pm(data:PMCreate,db:Session=Depends(get_db),u=Depends(role(*ENGINEER))):
    if not data.equipment_id and not data.manual_equipment_code:
        raise HTTPException(400, 'Equipment or manual equipment code is required')
    if data.equipment_id and not db.query(Equipment).filter_by(equipment_id=data.equipment_id).first():
        raise HTTPException(404,'Equipment not found')
    equipment_code = data.equipment_id or data.manual_equipment_code
    pid=f'PM-{equipment_code}-{db.query(PMPlan).filter(or_(PMPlan.equipment_id==data.equipment_id, PMPlan.manual_equipment_code==data.manual_equipment_code)).count()+1:03d}'
    o=PMPlan(pm_id=pid,**data.model_dump()); db.add(o); audit(db,u,'CREATE','PM',pid,new=data.model_dump()); db.commit(); db.refresh(o); return o

def register_plan_equipment(db, user, plant_id: str, code: str, name: str, maintenance_type: str):
    """Use a registered machine name, or add a new one from a preventive task."""
    code = (code or '').strip()[:50]
    name = (name or '').strip()[:150]
    if not code:
        return code, name, False
    found = db.query(Equipment).filter(func.lower(Equipment.equipment_id) == code.lower()).first()
    if found:
        return found.equipment_id, found.name, False
    if maintenance_type not in ('Preventive', 'Motor condition') or not name:
        return code, name, False
    created = Equipment(
        equipment_id=code,
        name=name,
        equipment_type='Machine',
        plant_id=plant_id,
        criticality='Important',
        status='Running',
        notes='Added from the preventive maintenance plan.',
    )
    db.add(created)
    db.flush()
    audit(db, user, 'CREATE', 'Equipment', code, new={'name': name, 'plant_id': plant_id, 'source': 'Preventive plan'})
    for engineer in db.query(User).filter(User.role.in_(tuple(ENGINEER)), User.is_active == True).all():
        notify(db, engineer.id, 'معدات جديدة', f'{code} — {name} أُضيفت إلى النظام من خطة الصيانة الوقائية.', 'equipment', code)
    schedule_engineer_push(
        db,
        kind='new_equipment',
        ref=code,
        title='معدة جديدة',
        body=f'{code} — {name} أُضيفت من خطة الصيانة الوقائية.',
        url='/index.html#equipment',
    )
    return code, name, True

def clean_annual_weeks(raw: str) -> str:
    marks = []
    for part in (raw or '').split(','):
        piece = part.strip()
        if not piece:
            continue
        month_text, _, week_text = piece.partition('-')
        if not month_text.isdigit() or not week_text.isdigit():
            continue
        month, week = int(month_text), int(week_text)
        if 1 <= month <= 12 and 1 <= week <= 4:
            token = f'{month}-{week}'
            if token not in marks:
                marks.append(token)
    return ','.join(marks)

def repeat_every_days(year: int, raw: str) -> list[date]:
    """Return each date in the year when the interval is a whole number of days."""
    text = (raw or '').strip()
    if not text.isdigit():
        return []
    step = int(text)
    if step < 1 or step > 366:
        return []
    cursor = date(year, 1, 1)
    end = date(year, 12, 31)
    found = []
    while cursor <= end:
        found.append(cursor)
        cursor += timedelta(days=step)
    return found

def week_token(value: date) -> str:
    if value.day <= 7:
        week = 1
    elif value.day <= 14:
        week = 2
    elif value.day <= 21:
        week = 3
    else:
        week = 4
    return f'{value.month}-{week}'

def drop_generated_task(db, row):
    cancel_unreleased_order(db, row)
    if not row.released_at:
        dispatch = db.query(PreventiveDispatch).filter_by(annual_task_id=row.id).first()
        if dispatch:
            db.query(PreventiveDispatchAssignment).filter_by(dispatch_id=dispatch.id).delete(synchronize_session=False)
            db.delete(dispatch)
        db.delete(row)

def sync_repeated_day_tasks(db, user, plan, plant_id: str):
    """Place each annual task on every repeated date and keep its maintenance type."""
    items = db.query(AnnualPMItem).filter_by(plan_id=plan.id).all()
    kept = {item.line_key for item in items if item.line_key}
    for item in items:
        if not item.line_key:
            continue
        dates = repeat_every_days(plan.year, item.frequency_time)
        existing = {
            row.work_date: row
            for row in db.query(AnnualPMDayTask).filter_by(plan_id=plan.id, source_key=item.line_key).all()
        }
        if not dates or (not item.machine_code and not item.machine_name):
            for row in existing.values():
                drop_generated_task(db, row)
            continue
        item.days = ','.join(value.isoformat() for value in dates)
        item.weeks = ','.join(dict.fromkeys(week_token(value) for value in dates))
        wanted = set(dates)
        for work_date, row in existing.items():
            if work_date not in wanted:
                drop_generated_task(db, row)
                continue
            if row.released_at:
                continue
            row.machine_code = item.machine_code
            row.machine_name = item.machine_name
            row.task = item.task
            row.maintenance_type = item.maintenance_type or 'Preventive'
            sync_corrective_work_order(db, user, plant_id, row)
        for work_date in dates:
            if work_date in existing:
                continue
            row = AnnualPMDayTask(
                plan_id=plan.id,
                work_date=work_date,
                sort_order=1,
                machine_code=item.machine_code,
                machine_name=item.machine_name,
                task=item.task,
                maintenance_type=item.maintenance_type or 'Preventive',
                source_key=item.line_key,
            )
            db.add(row)
            db.flush()
            sync_corrective_work_order(db, user, plant_id, row)
    db.flush()
    stale = db.query(AnnualPMDayTask).filter(
        AnnualPMDayTask.plan_id == plan.id,
        AnnualPMDayTask.source_key != '',
    )
    if kept:
        stale = stale.filter(AnnualPMDayTask.source_key.notin_(kept))
    for row in stale.all():
        drop_generated_task(db, row)

def clean_annual_days(raw: str, year: int) -> str:
    marks = []
    for part in (raw or '').split(','):
        piece = part.strip()
        try:
            value = date.fromisoformat(piece)
        except ValueError:
            continue
        if value.year == year and piece not in marks:
            marks.append(piece)
    return ','.join(marks)

def pack_plan_tasks(rows, limit=80, plant_names=None):
    shown = rows[:limit]
    items = []
    for row in shown:
        item = {
            'work_date': row.work_date.isoformat(),
            'machine_code': row.machine_code,
            'machine_name': row.machine_name,
            'task': row.task,
            'maintenance_type': row.maintenance_type or 'Preventive',
        }
        if plant_names is not None:
            item['plant_name'] = plant_names.get(row.plan_id) or ''
        items.append(item)
    return {'count': len(rows), 'items': items}

@app.get('/annual-pm/overview')
def annual_pm_overview(year: int, plant_id: str | None = None, db: Session = Depends(get_db), u=Depends(auth)):
    """Tasks that fall today, this week, and this month, plus task counts per plant."""
    events = sync_preventive_dispatches(db)
    db.commit()
    if events:
        queue_engineer_pushes(events)
    today = plant_now().date()
    plant_rows = db.query(Plant).all()
    names = {row.plant_id: row.name for row in plant_rows}
    active_ids = {row.plant_id for row in plant_rows if row.active is not False}
    counted = db.query(AnnualPMPlan.plant_id, func.count(AnnualPMItem.id)).outerjoin(
        AnnualPMItem,
        and_(AnnualPMItem.plan_id == AnnualPMPlan.id, AnnualPMItem.task != ''),
    ).filter(AnnualPMPlan.year == year).group_by(AnnualPMPlan.plant_id).all()
    plants = [{
        'plant_id': plant,
        'name': names.get(plant) or plant,
        'tasks': count or 0,
    } for plant, count in counted if plant in active_ids]
    plants.sort(key=lambda row: row['name'].lower())
    empty = {'count': 0, 'items': []}
    payload = {
        'on': today.isoformat(),
        'in_year': today.year == year,
        'week_number': 0,
        'week_from': '',
        'week_to': '',
        'month_number': today.month,
        'today': empty,
        'week': empty,
        'month': empty,
        'plants': plants,
    }
    if today.year != year:
        return payload
    plans = db.query(AnnualPMPlan).filter(AnnualPMPlan.year == year)
    if plant_id:
        plans = plans.filter(AnnualPMPlan.plant_id == plant_id)
    plan_rows = [row for row in plans.all() if row.plant_id in active_ids]
    if not plan_rows:
        return payload
    month_start = today.replace(day=1)
    month_end = (month_start + timedelta(days=32)).replace(day=1) - timedelta(days=1)
    week = 1 if today.day <= 7 else 2 if today.day <= 14 else 3 if today.day <= 21 else 4
    week_start_day = (week - 1) * 7 + 1
    week_end_day = month_end.day if week == 4 else min(week_start_day + 6, month_end.day)
    week_start = today.replace(day=week_start_day)
    week_end = today.replace(day=week_end_day)
    rows = db.query(AnnualPMDayTask).filter(
        AnnualPMDayTask.plan_id.in_([row.id for row in plan_rows]),
        AnnualPMDayTask.work_date >= month_start,
        AnnualPMDayTask.work_date <= month_end,
    ).order_by(AnnualPMDayTask.work_date, AnnualPMDayTask.sort_order, AnnualPMDayTask.id).all()
    plant_names = None if plant_id else {row.id: names.get(row.plant_id) or row.plant_id for row in plan_rows}
    payload.update({
        'week_number': week,
        'week_from': week_start.isoformat(),
        'week_to': week_end.isoformat(),
        'today': pack_plan_tasks([row for row in rows if row.work_date == today], plant_names=plant_names),
        'week': pack_plan_tasks([row for row in rows if week_start <= row.work_date <= week_end], plant_names=plant_names),
        'month': pack_plan_tasks(rows, limit=120, plant_names=plant_names),
    })
    return payload

def due_task_status(task, today: date, completed: bool) -> str:
    if completed:
        return 'Completed'
    if task.work_date < today:
        return 'Overdue'
    if task.work_date == today:
        return 'Due Today'
    if task.work_date <= today + timedelta(days=7):
        return 'Due This Week'
    if task.work_date.year == today.year and task.work_date.month == today.month:
        return 'Due This Month'
    return 'Upcoming'

@app.get('/annual-pm/due')
def annual_pm_due(year: int, plant_id: str | None = None, db: Session = Depends(get_db), u=Depends(auth)):
    """Real due, overdue, completed, and compliance figures for the annual plan."""
    events = sync_preventive_dispatches(db)
    db.commit()
    if events:
        queue_engineer_pushes(events)
    today = plant_now().date()
    plans = db.query(AnnualPMPlan).filter(AnnualPMPlan.year == year)
    if plant_id:
        plans = plans.filter(AnnualPMPlan.plant_id == plant_id)
    plan_rows = plans.all()
    plan_plant = {row.id: row.plant_id for row in plan_rows}
    names = {row.plant_id: row.name for row in db.query(Plant).all()}
    tasks = []
    if plan_plant:
        tasks = db.query(AnnualPMDayTask).filter(AnnualPMDayTask.plan_id.in_(plan_plant)).order_by(
            AnnualPMDayTask.work_date, AnnualPMDayTask.sort_order, AnnualPMDayTask.id
        ).all()
    order_ids = [row.work_order_id for row in tasks if row.work_order_id]
    orders = {
        row.work_order_id: row
        for row in db.query(WorkOrder).filter(WorkOrder.work_order_id.in_(order_ids)).all()
    } if order_ids else {}
    done_reports = db.query(DailyReportItem, DailyReport.report_date).join(
        DailyReport, DailyReport.id == DailyReportItem.report_id
    ).filter(
        DailyReportItem.maintenance_completed == True,
        DailyReport.report_date >= date(year, 1, 1),
        DailyReport.report_date <= date(year, 12, 31),
    ).all() if tasks else []
    done_by_order = {}
    done_on_day = {}
    for item, report_date in done_reports:
        if item.wo_id:
            done_by_order.setdefault(item.wo_id, []).append(report_date)
        code = (item.equipment_code or item.equipment_id or '').strip().lower()
        if code:
            done_on_day.setdefault((code, report_date.isoformat(), item.maintenance_type), True)
    items = []
    completed_count = overdue_count = missed_count = due_month = on_time = due_to_date = 0
    for task in tasks:
        finished = None
        completed = False
        order = orders.get(task.work_order_id) if task.work_order_id else None
        dispatch = dispatches.get(task.id)
        if order and order.status in ('Completed', 'Closed'):
            completed = True
            finished = order.closing_date.date() if order.closing_date else (order.end_time.date() if order.end_time else None)
        elif task.work_order_id and task.work_order_id in done_by_order:
            completed = True
            finished = min(done_by_order[task.work_order_id])
        elif done_on_day.get(((task.machine_code or '').strip().lower(), task.work_date.isoformat(), task.maintenance_type or 'Preventive')):
            completed = True
            finished = task.work_date
        status = due_task_status(task, today, completed)
        if not completed and task.work_date + timedelta(days=7) <= today:
            status = 'Missed'
        if completed:
            completed_count += 1
        if status in ('Overdue', 'Missed'):
            overdue_count += 1
        if status == 'Missed':
            missed_count += 1
        if status in ('Due Today', 'Due This Week', 'Due This Month') and task.work_date.month == today.month and task.work_date.year == today.year:
            due_month += 1
        if task.work_date <= today:
            due_to_date += 1
            if completed and (finished is None or finished <= task.work_date):
                on_time += 1
        plant = plan_plant.get(task.plan_id)
        items.append({
            'id': task.id,
            'work_date': task.work_date.isoformat(),
            'machine_code': task.machine_code,
            'machine_name': task.machine_name,
            'task': task.task,
            'maintenance_type': task.maintenance_type or 'Preventive',
            'plant_id': plant,
            'plant_name': names.get(plant) or plant or '',
            'status': status,
            'work_order_id': task.work_order_id,
        })
    compliance = round(on_time * 100 / due_to_date, 1) if due_to_date else None
    return {
        'total': len(items),
        'due_month': due_month,
        'overdue': overdue_count,
        'completed': completed_count,
            'missed': missed_count,
        'compliance': compliance,
        'items': items,
    }

@app.get('/annual-pm', response_model=AnnualPMOut)
def annual_pm(plant_id: str, year: int, db: Session = Depends(get_db), u=Depends(auth)):
    plan = db.query(AnnualPMPlan).filter_by(plant_id=plant_id, year=year).first()
    items = []
    if plan:
        items = db.query(AnnualPMItem).filter_by(plan_id=plan.id).order_by(AnnualPMItem.sort_order, AnnualPMItem.id).all()
    return {'plant_id': plant_id, 'year': year, 'items': items}

@app.put('/annual-pm', response_model=AnnualPMOut)
def save_annual_pm(data: AnnualPMSave, db: Session = Depends(get_db), u=Depends(role(*ENGINEER))):
    active_plant_or_404(db, data.plant_id)
    if data.year < 2000 or data.year > 2100:
        raise HTTPException(400, 'Choose a year between 2000 and 2100')
    if len(data.items) > 400:
        raise HTTPException(400, 'A plan can hold up to 400 tasks')
    cleaned = []
    created_equipment = []
    for item in data.items:
        machine_code = item.machine_code.strip()[:80]
        machine_name = item.machine_name.strip()[:150]
        task = item.task.strip()
        frequency_time = item.frequency_time.strip()[:40]
        frequency_hours = item.frequency_hours.strip()[:40]
        maintenance_type = (item.maintenance_type or 'Preventive').strip()
        line_key = item.line_key.strip()[:40]
        line_id = item.line_id.strip()[:80]
        weeks = clean_annual_weeks(item.weeks)
        days = clean_annual_days(item.days, data.year)
        repeated = repeat_every_days(data.year, frequency_time)
        if not any([machine_code, machine_name, task, frequency_time, frequency_hours, weeks, days]):
            continue
        if not task:
            raise HTTPException(400, 'Each plan row needs a task description')
        if repeated and not machine_code and not machine_name:
            raise HTTPException(400, 'A repeated task needs an equipment number or name')
        if maintenance_type not in MAINT_TYPES:
            raise HTTPException(400, 'Choose a maintenance type.')
        if line_id and not db.query(PlantLine).filter_by(line_id=line_id, plant_id=data.plant_id).first():
            raise HTTPException(400, 'The line number does not belong to the selected plant')
        machine_code, machine_name, added = register_plan_equipment(db, u, data.plant_id, machine_code, machine_name, maintenance_type)
        if added:
            created_equipment.append(machine_code)
        cleaned.append({
            'machine_code': machine_code,
            'machine_name': machine_name,
            'task': task,
            'frequency_time': frequency_time,
            'frequency_hours': frequency_hours,
            'maintenance_type': maintenance_type,
            'line_key': line_key,
            'line_id': line_id,
            'weeks': weeks,
            'days': days,
        })
    plan = db.query(AnnualPMPlan).filter_by(plant_id=data.plant_id, year=data.year).first()
    if not plan:
        plan = AnnualPMPlan(plant_id=data.plant_id, year=data.year)
        db.add(plan)
        db.flush()
    db.query(AnnualPMItem).filter_by(plan_id=plan.id).delete()
    seen_keys = set()
    for index, item in enumerate(cleaned):
        line_key = item['line_key']
        if not line_key or line_key in seen_keys:
            line_key = f'L{index}-{secrets.token_hex(4)}'
            item['line_key'] = line_key
        seen_keys.add(line_key)
        db.add(AnnualPMItem(plan_id=plan.id, sort_order=index, **item))
    db.flush()
    sync_repeated_day_tasks(db, u, plan, data.plant_id)
    audit(db, u, 'SAVE', 'AnnualPM', f'{data.plant_id}-{data.year}', new={'tasks': len(cleaned)})
    db.commit()
    items = db.query(AnnualPMItem).filter_by(plan_id=plan.id).order_by(AnnualPMItem.sort_order, AnnualPMItem.id).all()
    return {'plant_id': data.plant_id, 'year': data.year, 'items': items, 'new_equipment': created_equipment}

def annual_plan_for(db: Session, plant_id: str, year: int) -> AnnualPMPlan:
    plan = db.query(AnnualPMPlan).filter_by(plant_id=plant_id, year=year).first()
    if plan:
        return plan
    plan = AnnualPMPlan(plant_id=plant_id, year=year)
    db.add(plan)
    db.flush()
    return plan

def equipment_for_day_task(db, plant_id, machine_code):
    code = (machine_code or '').strip()
    if not code:
        return None
    found = db.query(Equipment).filter(
        func.lower(Equipment.equipment_id) == code.lower(),
        Equipment.plant_id == plant_id,
    ).first()
    if found:
        return found
    return db.query(Equipment).filter(func.lower(Equipment.equipment_id) == code.lower()).first()

def cancel_unreleased_order(db, task):
    """Drop a corrective order that has not been sent to a technician yet."""
    if task.released_at or not task.work_order_id:
        return
    order = db.query(WorkOrder).filter_by(work_order_id=task.work_order_id).first()
    if order and order.status == 'Open' and not order.assigned_technician_id:
        order.status = 'Cancelled'
    task.work_order_id = None

def fill_order_equipment(order, equipment, plant_id, machine_code, machine_name):
    if equipment:
        order.equipment_id = equipment.equipment_id
        order.manual_equipment_code = None
        order.manual_equipment_name = None
        order.manual_plant_id = None
        return
    order.equipment_id = None
    order.manual_equipment_code = machine_code or machine_name or None
    order.manual_equipment_name = machine_name or None
    order.manual_plant_id = plant_id

def active_technician_ids(db):
    return [
        row.technician_id
        for row in db.query(Technician).filter(Technician.status == 'Active').order_by(Technician.id).all()
        if row.technician_id
    ]

def release_task_order(db, task):
    """Send the corrective order to every active technician the day before its date."""
    if task.maintenance_type != 'Corrective' or not task.work_order_id or task.released_at:
        return False
    if task.work_date > date.today() + timedelta(days=1):
        return False
    technician_ids = active_technician_ids(db)
    if not technician_ids:
        return False
    order = db.query(WorkOrder).filter_by(work_order_id=task.work_order_id).first()
    if not order or order.status in ('Cancelled', 'Closed', 'Completed'):
        return False
    apply_assignment(db, None, order, technician_ids, had_assignees=False)
    task.released_at = datetime.utcnow()
    task.technician_id = None
    return True

def sync_corrective_work_order(db, user, plant_id, task):
    if task.maintenance_type != 'Corrective':
        cancel_unreleased_order(db, task)
        if not task.released_at:
            task.technician_id = None
        return
    task.technician_id = None
    equipment = equipment_for_day_task(db, plant_id, task.machine_code)
    order = db.query(WorkOrder).filter_by(work_order_id=task.work_order_id).first() if task.work_order_id else None
    if order and order.status == 'Cancelled':
        order = None
        task.work_order_id = None
        task.released_at = None
    if order and task.released_at:
        return
    if order is None:
        order = WorkOrder(
            work_order_id=draft_work_order_id(),
            work_order_number=None,
            records_committed=False,
            work_order_type='Corrective',
            priority='Medium',
            status='Open',
            problem_description=task.task,
            work_description=task.task,
            planned_date=task.work_date,
            request_date=date.today(),
            created_by=user.username if user else 'SYSTEM',
        )
        fill_order_equipment(order, equipment, plant_id, task.machine_code, task.machine_name)
        db.add(order)
        db.flush()
        task.work_order_id = order.work_order_id
        audit(db, user, 'CREATE', 'WorkOrder', order.work_order_id, new={'source': 'Annual plan', 'planned_date': str(task.work_date)})
    else:
        order.work_order_type = 'Corrective'
        order.problem_description = task.task
        order.work_description = task.task
        order.planned_date = task.work_date
        fill_order_equipment(order, equipment, plant_id, task.machine_code, task.machine_name)
    release_task_order(db, task)

def release_due_corrective_orders(db):
    """Assign corrective plan orders on the day before their scheduled date."""
    due = db.query(AnnualPMDayTask).filter(
        AnnualPMDayTask.maintenance_type == 'Corrective',
        AnnualPMDayTask.work_order_id.isnot(None),
        AnnualPMDayTask.released_at.is_(None),
        AnnualPMDayTask.work_date <= date.today() + timedelta(days=1),
    ).all()
    sent = 0
    for task in due:
        if release_task_order(db, task):
            sent += 1
    if sent:
        db.commit()
    return sent

def sync_preventive_dispatches(db):
    """Create one approval draft for each newly due annual preventive occurrence."""
    now = plant_now()
    today = now.date()
    start_date = today - timedelta(days=6)
    tasks = db.query(AnnualPMDayTask).filter(
        AnnualPMDayTask.work_order_id.is_(None),
        AnnualPMDayTask.work_date >= start_date,
        AnnualPMDayTask.work_date <= today,
    ).order_by(AnnualPMDayTask.work_date, AnnualPMDayTask.id).all()
    events = []
    engineers = db.query(User).filter(User.role.in_(tuple(ENGINEER)), User.is_active == True).all()
    for task in tasks:
        dispatch = db.query(PreventiveDispatch).filter_by(annual_task_id=task.id).first()
        deadline = datetime.combine(task.work_date + timedelta(days=7), datetime.min.time())
        if dispatch is None:
            dispatch = PreventiveDispatch(
                annual_task_id=task.id,
                status='Expired' if now >= deadline else 'Needs Approval',
                created_at=datetime.combine(task.work_date, datetime.min.time()),
                expires_at=deadline,
            )
            db.add(dispatch)
            db.flush()
            if dispatch.status == 'Needs Approval':
                plan = db.get(AnnualPMPlan, task.plan_id)
                plant = db.query(Plant).filter_by(plant_id=plan.plant_id).first() if plan else None
                equipment_label = task.machine_code or task.machine_name or 'Equipment'
                body = f'{equipment_label} — {task.task}. Select technicians and send it before the 7-day deadline.'
                for engineer in engineers:
                    notify(db, engineer.id, 'Preventive maintenance needs approval and dispatch', body, 'pm_dispatch', str(dispatch.id))
                events.append({
                    'kind': 'pm_dispatch',
                    'ref': f'pm-dispatch-{dispatch.id}',
                    'title': 'Preventive maintenance needs approval and dispatch',
                    'body': f'{plant.name if plant else "Plant"}: {equipment_label} — {task.task}',
                    'url': '/index.html#work-orders',
                })
        if dispatch.status in ('Needs Approval', 'Awaiting Acceptance') and now >= dispatch.expires_at:
            dispatch.status = 'Expired'
            for assignment in db.query(PreventiveDispatchAssignment).filter_by(dispatch_id=dispatch.id, response='Pending').all():
                assignment.response = 'Expired'
                assignment.responded_at = now
    expired = db.query(PreventiveDispatch).filter(
        PreventiveDispatch.status.in_(('Needs Approval', 'Awaiting Acceptance')),
        PreventiveDispatch.expires_at <= now,
    ).all()
    for dispatch in expired:
        dispatch.status = 'Expired'
        for assignment in db.query(PreventiveDispatchAssignment).filter_by(dispatch_id=dispatch.id, response='Pending').all():
            assignment.response = 'Expired'
            assignment.responded_at = now
    db.flush()
    return events

def start_preventive_dispatch_worker():
    if getattr(start_preventive_dispatch_worker, 'started', False):
        return
    start_preventive_dispatch_worker.started = True

    def loop():
        import time as sleeper
        while True:
            sleeper.sleep(300)
            session = SessionLocal()
            try:
                events = sync_preventive_dispatches(session)
                session.commit()
                if events:
                    queue_engineer_pushes(events)
            except Exception:
                session.rollback()
            finally:
                session.close()

    threading.Thread(target=loop, name='preventive-dispatch', daemon=True).start()

def start_corrective_release_worker():
    if getattr(start_corrective_release_worker, 'started', False):
        return
    start_corrective_release_worker.started = True

    def loop():
        import time as sleeper
        while True:
            sleeper.sleep(900)
            session = SessionLocal()
            try:
                release_due_corrective_orders(session)
            except Exception:
                session.rollback()
            finally:
                session.close()

    threading.Thread(target=loop, name='corrective-release', daemon=True).start()

def preventive_dispatch_out(db, dispatch):
    task = db.get(AnnualPMDayTask, dispatch.annual_task_id)
    plan = db.get(AnnualPMPlan, task.plan_id) if task else None
    plant = db.query(Plant).filter_by(plant_id=plan.plant_id).first() if plan else None
    equipment = equipment_for_day_task(db, plan.plant_id, task.machine_code) if plan and task else None
    line = db.query(PlantLine).filter_by(line_id=equipment.line_id).first() if equipment and equipment.line_id else None
    plan_item = db.query(AnnualPMItem).filter_by(plan_id=plan.id, line_key=task.source_key).first() if plan and task and task.source_key else None
    assignments = db.query(PreventiveDispatchAssignment).filter_by(dispatch_id=dispatch.id).order_by(PreventiveDispatchAssignment.id).all()
    return {
        'id': dispatch.id,
        'annual_task_id': dispatch.annual_task_id,
        'status': dispatch.status,
        'work_order_id': dispatch.work_order_id,
        'created_at': dispatch.created_at,
        'expires_at': dispatch.expires_at,
        'sent_at': dispatch.sent_at,
        'accepted_at': dispatch.accepted_at,
        'work_date': task.work_date if task else None,
        'machine_code': task.machine_code if task else '',
        'machine_name': (equipment.name if equipment else (task.machine_name if task else '')),
        'task': task.task if task else '',
        'maintenance_type': task.maintenance_type if task else 'Preventive',
        'plant_id': plan.plant_id if plan else '',
        'plant_name': plant.name if plant else (plan.plant_id if plan else ''),
        'line_id': equipment.line_id if equipment else '',
        'line_name': line.name if line else '',
        'frequency_time': plan_item.frequency_time if plan_item else '',
        'frequency_hours': plan_item.frequency_hours if plan_item else '',
        'technician_ids': [row.technician_id for row in assignments],
        'assignment_states': [{'technician_id': row.technician_id, 'response': row.response} for row in assignments],
    }


@app.get('/preventive-dispatches')
def preventive_dispatches(db: Session = Depends(get_db), u=Depends(auth)):
    events = sync_preventive_dispatches(db)
    db.commit()
    if events:
        queue_engineer_pushes(events)
    now = plant_now()
    if u.role in ENGINEER:
        rows = db.query(PreventiveDispatch).filter_by(status='Needs Approval').order_by(PreventiveDispatch.expires_at, PreventiveDispatch.id).all()
    elif is_technician_account(u) and u.technician_id:
        ids = db.query(PreventiveDispatchAssignment.dispatch_id).filter_by(technician_id=u.technician_id, response='Pending')
        rows = db.query(PreventiveDispatch).filter(
            PreventiveDispatch.id.in_(ids),
            PreventiveDispatch.status == 'Awaiting Acceptance',
            PreventiveDispatch.expires_at > now,
        ).order_by(PreventiveDispatch.expires_at, PreventiveDispatch.id).all()
    else:
        raise HTTPException(403, 'Preventive dispatches are available to maintenance engineers and technicians')
    return [preventive_dispatch_out(db, row) for row in rows]


@app.post('/preventive-dispatches/{dispatch_id}/send')
def send_preventive_dispatch(dispatch_id: int, data: PreventiveDispatchSend, db: Session = Depends(get_db), u=Depends(role(*ENGINEER))):
    sync_preventive_dispatches(db)
    dispatch = db.get(PreventiveDispatch, dispatch_id)
    if not dispatch:
        raise HTTPException(404, 'Preventive task not found')
    now = plant_now()
    if now >= dispatch.expires_at:
        dispatch.status = 'Expired'
        db.commit()
        raise HTTPException(410, 'The 7-day acceptance period has ended')
    if dispatch.status != 'Needs Approval':
        raise HTTPException(409, 'This task is no longer waiting for approval')
    technician_ids = list(dict.fromkeys((item or '').strip() for item in data.technician_ids if (item or '').strip()))
    if not technician_ids:
        raise HTTPException(400, 'Select at least one technician')
    active = {row.technician_id for row in db.query(Technician).filter(Technician.status == 'Active', Technician.technician_id.in_(technician_ids)).all()}
    if active != set(technician_ids):
        raise HTTPException(400, 'One or more selected technicians are inactive or unavailable')
    db.query(PreventiveDispatchAssignment).filter_by(dispatch_id=dispatch.id).delete(synchronize_session=False)
    task = db.get(AnnualPMDayTask, dispatch.annual_task_id)
    plan = db.get(AnnualPMPlan, task.plan_id) if task else None
    for technician_id in technician_ids:
        db.add(PreventiveDispatchAssignment(dispatch_id=dispatch.id, technician_id=technician_id, response='Pending', assigned_at=now))
        account = db.query(User).filter_by(technician_id=technician_id, is_active=True).first()
        if account:
            notify(db, account.id, 'Preventive maintenance work order', f'{task.machine_code} — {task.task}. Open and accept before the 7-day deadline.', 'pm_dispatch', str(dispatch.id))
    dispatch.status = 'Awaiting Acceptance'
    dispatch.sent_at = now
    audit(db, u, 'SEND', 'PreventiveDispatch', dispatch.id, new={'technician_ids': technician_ids, 'expires_at': dispatch.expires_at})
    db.commit()
    queue_preventive_dispatch_pushes(technician_ids, dispatch.id, task.machine_code, task.machine_name, task.task)
    return preventive_dispatch_out(db, dispatch)


@app.post('/preventive-dispatches/{dispatch_id}/respond')
def respond_preventive_dispatch(dispatch_id: int, data: PreventiveDispatchResponse, db: Session = Depends(get_db), u=Depends(auth)):
    if not is_technician_account(u) or not u.technician_id:
        raise HTTPException(403, 'Only the assigned technician can respond')
    events = sync_preventive_dispatches(db)
    dispatch = db.get(PreventiveDispatch, dispatch_id)
    if not dispatch:
        raise HTTPException(404, 'Preventive task not found')
    if plant_now() >= dispatch.expires_at or dispatch.status == 'Expired':
        db.commit()
        raise HTTPException(410, 'The 7-day acceptance period has ended')
    if dispatch.status != 'Awaiting Acceptance':
        raise HTTPException(409, 'This task is not waiting for a technician response')
    assignment = db.query(PreventiveDispatchAssignment).filter_by(dispatch_id=dispatch.id, technician_id=u.technician_id).first()
    if not assignment or assignment.response != 'Pending':
        raise HTTPException(403, 'This task was not sent to your account')
    decision = (data.decision or '').strip().lower()
    now = plant_now()
    if decision == 'rejected':
        assignment.response = 'Rejected'
        assignment.responded_at = now
        remaining = db.query(PreventiveDispatchAssignment).filter_by(dispatch_id=dispatch.id, response='Pending').count()
        if not remaining:
            dispatch.status = 'Needs Approval'
            task = db.get(AnnualPMDayTask, dispatch.annual_task_id)
            for engineer in db.query(User).filter(User.role.in_(tuple(ENGINEER)), User.is_active == True).all():
                notify(db, engineer.id, 'Preventive maintenance needs a new assignment', f'{task.machine_code} — all assigned technicians declined. Choose another team.', 'pm_dispatch', str(dispatch.id))
        db.commit()
        return {'status': dispatch.status, 'decision': 'Rejected'}
    if decision != 'accepted':
        raise HTTPException(400, 'Decision must be Accepted or Rejected')

    task = db.get(AnnualPMDayTask, dispatch.annual_task_id)
    plan = db.get(AnnualPMPlan, task.plan_id) if task else None
    if not task or not plan:
        raise HTTPException(404, 'The annual maintenance task no longer exists')
    plan_item = db.query(AnnualPMItem).filter_by(plan_id=plan.id, line_key=task.source_key).first() if task.source_key else None
    equipment = equipment_for_day_task(db, plan.plant_id, task.machine_code)
    work_order_key = draft_work_order_id()
    order = WorkOrder(
        work_order_id=work_order_key,
        work_order_number=None,
        work_order_type=task.maintenance_type if task.maintenance_type in MAINT_TYPES else 'Preventive',
        priority='Medium',
        status='In Progress',
        problem_description=task.task,
        work_description=task.task,
        pm_details='; '.join(part for part in [f"Frequency days: {plan_item.frequency_time}" if plan_item and plan_item.frequency_time else '', f"Running hours: {plan_item.frequency_hours}" if plan_item and plan_item.frequency_hours else '', f"Scheduled: {task.work_date.isoformat()}"] if part),
        planned_date=task.work_date,
        request_date=now.date(),
        assigned_technician_id=u.technician_id,
        created_by='Annual PM approval',
        records_committed=False,
    )
    fill_order_equipment(order, equipment, plan.plant_id, task.machine_code, task.machine_name)
    db.add(order)
    db.flush()
    db.add(WorkOrderAssignment(work_order_id=order.work_order_id, technician_id=u.technician_id, response='Accepted', assigned_at=dispatch.sent_at or dispatch.created_at, responded_at=now))
    task.work_order_id = order.work_order_id
    task.technician_id = u.technician_id
    task.released_at = now
    dispatch.status = 'Accepted'
    dispatch.accepted_at = now
    dispatch.work_order_id = order.work_order_id
    for other in db.query(PreventiveDispatchAssignment).filter_by(dispatch_id=dispatch.id).all():
        if other.technician_id != u.technician_id and other.response == 'Pending':
            other.response = 'Rejected'
            other.responded_at = now
    audit(db, u, 'ACCEPT', 'PreventiveDispatch', dispatch.id, new={'work_order_id': order.work_order_id})
    db.commit()
    db.refresh(order)
    return {'status': dispatch.status, 'work_order_id': order.work_order_id}


@app.get('/annual-pm/days', response_model=list[AnnualDayTaskOut])
def annual_pm_days(plant_id: str, year: int, date_from: date, date_to: date, db: Session = Depends(get_db), u=Depends(auth)):
    release_due_corrective_orders(db)
    plan = db.query(AnnualPMPlan).filter_by(plant_id=plant_id, year=year).first()
    if not plan:
        return []
    return db.query(AnnualPMDayTask).filter(
        AnnualPMDayTask.plan_id == plan.id,
        AnnualPMDayTask.work_date >= date_from,
        AnnualPMDayTask.work_date <= date_to,
    ).order_by(AnnualPMDayTask.work_date, AnnualPMDayTask.sort_order, AnnualPMDayTask.id).all()

@app.put('/annual-pm/days', response_model=list[AnnualDayTaskOut])
def save_annual_pm_days(data: AnnualDaySave, db: Session = Depends(get_db), u=Depends(role(*ENGINEER))):
    active_plant_or_404(db, data.plant_id)
    if data.date_from.year != data.year or data.date_to.year != data.year or data.date_from > data.date_to:
        raise HTTPException(400, 'The week dates must stay inside the selected year')
    if len(data.items) > 300:
        raise HTTPException(400, 'A week can hold up to 300 tasks')
    cleaned = []
    for item in data.items:
        machine_code = item.machine_code.strip()[:80]
        machine_name = item.machine_name.strip()[:150]
        task = item.task.strip()
        maintenance_type = (item.maintenance_type or 'Preventive').strip()
        if not any([machine_code, machine_name, task]):
            continue
        if item.work_date < data.date_from or item.work_date > data.date_to:
            raise HTTPException(400, 'A task date is outside this week')
        if not task:
            raise HTTPException(400, 'Each task needs a description of the work')
        if not machine_code and not machine_name:
            raise HTTPException(400, 'Each task needs an equipment number or name')
        if maintenance_type not in MAINT_TYPES:
            raise HTTPException(400, 'Choose a maintenance type.')
        machine_code, machine_name, _added = register_plan_equipment(db, u, data.plant_id, machine_code, machine_name, maintenance_type)
        cleaned.append({
            'id': item.id,
            'work_date': item.work_date,
            'machine_code': machine_code,
            'machine_name': machine_name,
            'task': task,
            'maintenance_type': maintenance_type,
        })
    plan = annual_plan_for(db, data.plant_id, data.year)
    existing_rows = db.query(AnnualPMDayTask).filter(
        AnnualPMDayTask.plan_id == plan.id,
        AnnualPMDayTask.work_date >= data.date_from,
        AnnualPMDayTask.work_date <= data.date_to,
    ).all()
    existing = {row.id: row for row in existing_rows}
    kept = set()
    order = {}
    for item in cleaned:
        key = item['work_date']
        order[key] = order.get(key, 0) + 1
        row = existing.get(item['id']) if item['id'] else None
        if row is None:
            row = AnnualPMDayTask(plan_id=plan.id)
            db.add(row)
        else:
            kept.add(row.id)
        row.sort_order = order[key]
        row.work_date = item['work_date']
        row.machine_code = item['machine_code']
        row.machine_name = item['machine_name']
        row.task = item['task']
        row.maintenance_type = item['maintenance_type']
        sync_corrective_work_order(db, u, data.plant_id, row)
    for row in existing_rows:
        if row.id not in kept:
            cancel_unreleased_order(db, row)
            dispatch = db.query(PreventiveDispatch).filter_by(annual_task_id=row.id).first()
            if dispatch:
                db.query(PreventiveDispatchAssignment).filter_by(dispatch_id=dispatch.id).delete(synchronize_session=False)
                db.delete(dispatch)
            db.delete(row)
    audit(db, u, 'SAVE', 'AnnualPMDay', f'{data.plant_id}-{data.year}', new={'tasks': len(cleaned)})
    db.commit()
    return db.query(AnnualPMDayTask).filter(
        AnnualPMDayTask.plan_id == plan.id,
        AnnualPMDayTask.work_date >= data.date_from,
        AnnualPMDayTask.work_date <= data.date_to,
    ).order_by(AnnualPMDayTask.work_date, AnnualPMDayTask.sort_order, AnnualPMDayTask.id).all()

@app.get('/sops')
def sops(equipment_id:str|None=None,db:Session=Depends(get_db),u=Depends(auth)):
    equipment_rows = db.query(Equipment).order_by(Equipment.equipment_type, Equipment.equipment_id).all()
    by_category = {}
    equipment_categories = {}
    for item in equipment_rows:
        category = (item.equipment_type or '').strip()
        key = category.casefold()
        if not key:
            continue
        by_category.setdefault(key, {'name': category, 'equipment_ids': []})['equipment_ids'].append(item.equipment_id)
        equipment_categories[item.equipment_id] = key

    category_manuals = {row.category.casefold(): row for row in db.query(SOPCategoryManual).all()}
    single_equipment_ids = {row.equipment_id for row in db.query(SOPEquipmentManual.equipment_id).all()}
    legacy = {}
    for row in db.query(SOP).order_by(SOP.id).all():
        if not (row.document_path or re.search(r'Published|Approved', row.status or '', re.I)):
            continue
        category_key = equipment_categories.get(row.equipment_id)
        if row.equipment_id in single_equipment_ids:
            continue
        if category_key and category_key not in legacy:
            legacy[category_key] = row

    result = []
    for key, group in by_category.items():
        source = category_manuals.get(key)
        old = legacy.get(key) if source is None else None
        if source is None and old is None:
            continue
        if equipment_id and equipment_id not in group['equipment_ids']:
            continue
        result.append({
            'sop_id': f"SOP-CAT-{len(result) + 1:03d}",
            'equipment_id': None,
            'equipment_ids': group['equipment_ids'],
            'category': group['name'],
            'category_sop': True,
            'title': source.title if source else old.title,
            'sop_type': group['name'],
            'revision': source.revision if source else old.revision,
            'effective_date': source.effective_date.isoformat() if source and source.effective_date else (old.effective_date.isoformat() if old and old.effective_date else None),
            'status': source.status if source else old.status,
            'document_path': source.filename if source else old.document_path,
            'source_equipment_id': None if source else old.equipment_id,
        })
    equipment_manuals = {row.equipment_id: row for row in db.query(SOPEquipmentManual).all()}
    for equipment in equipment_rows:
        source = equipment_manuals.get(equipment.equipment_id)
        if source is None:
            continue
        if equipment_id and equipment.equipment_id != equipment_id:
            continue
        result.append({
            'sop_id': f'SOP-EQ-{equipment.equipment_id}', 'equipment_id': equipment.equipment_id,
            'equipment_ids': [equipment.equipment_id], 'equipment_name': equipment.name,
            'category': equipment.equipment_type or '', 'category_sop': False,
            'title': source.title, 'sop_type': equipment.equipment_type or 'Equipment SOP',
            'revision': source.revision, 'effective_date': source.effective_date.isoformat() if source.effective_date else None,
            'status': source.status, 'document_path': source.filename, 'source_equipment_id': equipment.equipment_id,
        })
    return result

@app.get('/sop-category-manual')
def get_sop_category_manual(category: str, db: Session = Depends(get_db), u=Depends(auth)):
    row = db.query(SOPCategoryManual).filter(func.lower(SOPCategoryManual.category) == category.strip().lower()).first()
    if row:
        try:
            document = json.loads(row.document or '{}')
        except Exception:
            document = {}
        return {'category': row.category, 'filename': row.filename, 'title': row.title or document.get('title') or '',
                'revision': row.revision, 'effective_date': row.effective_date.isoformat() if row.effective_date else None,
                'status': row.status, 'document': document}
    equipment = db.query(Equipment).filter(func.lower(Equipment.equipment_type) == category.strip().lower()).order_by(Equipment.equipment_id).all()
    for item in equipment:
        if db.query(SOPEquipmentManual.equipment_id).filter_by(equipment_id=item.equipment_id).first():
            continue
        manual = db.query(SOPManual).filter_by(equipment_id=item.equipment_id).first()
        if manual:
            payload = sop_manual_payload(manual)
            payload['category'] = category
            return payload
    raise HTTPException(404, 'No SOP is published for this category.')

@app.post('/sops')
def create_sop(data:SOPCreate,db:Session=Depends(get_db),u=Depends(role(*ENGINEER))):
    raise HTTPException(400, 'Publish one Excel SOP file for a category.')

def publish_equipment_sop(db, equipment_id, title, filename, u):
    """Keep exactly one published SOP registry row for the machine."""
    title = ((title or '').strip() or 'Standard operating procedure')[:200]
    filename = ((filename or '').strip() or None)
    rows = db.query(SOP).filter_by(equipment_id=equipment_id).order_by(SOP.id).all()
    primary = rows[0] if rows else None
    for extra in rows[1:]:
        db.delete(extra)
    if primary:
        primary.title = title
        primary.status = 'Published'
        primary.revision = primary.revision or '01'
        primary.document_path = filename
        if not primary.effective_date:
            primary.effective_date = date.today()
        primary.sop_type = primary.sop_type or 'Operating manual'
        audit(db, u, 'PUBLISH', 'SOP', primary.sop_id, new={'title': title, 'filename': filename})
        return primary
    sid = f'SOP-{equipment_id}'
    if db.query(SOP).filter_by(sop_id=sid).first():
        sid = f'SOP-{equipment_id}-{int(datetime.utcnow().timestamp())}'
    primary = SOP(
        sop_id=sid,
        equipment_id=equipment_id,
        title=title,
        sop_type='Operating manual',
        revision='01',
        effective_date=date.today(),
        status='Published',
        document_path=filename,
    )
    db.add(primary)
    audit(db, u, 'PUBLISH', 'SOP', sid, new={'title': title, 'filename': filename})
    return primary

def sop_manual_payload(row):
    if not row:
        return None
    try:
        document = json.loads(row.document or '{}')
    except Exception:
        document = {}
    if not isinstance(document, dict):
        document = {}
    return {
        'equipment_id': row.equipment_id,
        'filename': row.filename,
        'title': row.title or document.get('title') or '',
        'updated_at': row.updated_at.isoformat() if row.updated_at else None,
        'document': document,
    }

def sop_paragraph_payload(equipment_id, rows, manual=None):
    return {
        'equipment_id': equipment_id,
        'items': [{'position': row.position, 'body': row.body or ''} for row in rows],
        'manual': sop_manual_payload(manual),
    }

@app.get('/equipment/{equipment_id}/sop-paragraphs')
def get_sop_paragraphs(equipment_id:str, db:Session=Depends(get_db), u=Depends(auth)):
    equipment = db.query(Equipment).filter_by(equipment_id=equipment_id).first()
    if not equipment:
        raise HTTPException(404, 'Equipment not found')
    equipment_manual = db.query(SOPEquipmentManual).filter_by(equipment_id=equipment_id).first()
    if equipment_manual:
        try:
            document = json.loads(equipment_manual.document or '{}')
        except Exception:
            document = {}
        return {'equipment_id': equipment_id, 'items': [], 'manual': {
            'category': equipment.equipment_type or '', 'filename': equipment_manual.filename,
            'title': equipment_manual.title or document.get('title') or '', 'revision': equipment_manual.revision,
            'effective_date': equipment_manual.effective_date.isoformat() if equipment_manual.effective_date else None,
            'status': equipment_manual.status, 'document': document,
        }}
    category_manual = db.query(SOPCategoryManual).filter(func.lower(SOPCategoryManual.category) == (equipment.equipment_type or '').strip().lower()).first()
    if category_manual:
        try:
            document = json.loads(category_manual.document or '{}')
        except Exception:
            document = {}
        return {'equipment_id': equipment_id, 'items': [], 'manual': {
            'category': category_manual.category, 'filename': category_manual.filename,
            'title': category_manual.title or document.get('title') or '', 'document': document,
        }}
    category_equipment = db.query(Equipment).filter(func.lower(Equipment.equipment_type) == (equipment.equipment_type or '').strip().lower()).order_by(Equipment.equipment_id).all()
    for category_item in category_equipment:
        shared_manual = db.query(SOPManual).filter_by(equipment_id=category_item.equipment_id).first()
        if shared_manual:
            return sop_paragraph_payload(equipment_id, [], shared_manual)
    rows = db.query(SOPParagraph).filter_by(equipment_id=equipment_id).order_by(SOPParagraph.position, SOPParagraph.id).all()
    return sop_paragraph_payload(equipment_id, rows, None)

SOP_IMPORT_MAX_BYTES = 2_000_000
_SOP_SSML = '{http://schemas.openxmlformats.org/spreadsheetml/2006/main}'
_SOP_SKIP_LABELS = {
    'standard operating procedure', 'mechanical maintenance department', 'sop paragraphs',
    'paragraph', 'no.', 'no', 'form no.:', 'form no.', 'machine number', 'machine name',
    'location / section', 'manufacturer', 'no sop paragraphs yet.',
    'إجراء التشغيل القياسي', 'قسم الصيانة الميكانيكية', 'فقرات إجراء التشغيل',
    'الفقرة', 'تسلسل', 'رقم النموذج:', 'رقم المعدة', 'اسم المعدة', 'الموقع / القسم',
    'الشركة المصنعة', 'لا توجد فقرات لهذا الإجراء.',
}
_SOP_META_LABELS = ('رقم الوثيقة', 'اسم المعدة', 'الموقع / القسم', 'الموقع', 'القسم')
_SOP_SAFETY_MARKERS = ('وصف المتطلب', 'الفئة', 'معدات الوقاية', 'إجراءات العزل', 'تصاريح العمل')
_SOP_STEP_MARKERS = ('المرحلة الرئيسية', 'الإجراء والخطوات', 'المعايير والقياسات', 'ملاحظات السلامة')

def _sop_clean_paragraphs(items, allow_empty=False):
    cleaned = []
    for body in items:
        text = str(body or '').replace('\r\n', '\n').replace('\r', '\n').strip()
        text = re.sub(r'^(?:\d{1,3}|[٠-٩]{1,3})[\.\)\-:\s]+', '', text).strip()
        if not text:
            continue
        if text.lower() in _SOP_SKIP_LABELS:
            continue
        if len(text) > 4000:
            raise HTTPException(400, 'A paragraph is too long.')
        cleaned.append(text)
    if not cleaned and not allow_empty:
        raise HTTPException(400, 'No SOP paragraphs found in the file.')
    if len(cleaned) > 80:
        raise HTTPException(400, 'An SOP can hold 80 paragraphs.')
    return cleaned

def _sop_cell_text(cell, shared):
    kind = cell.attrib.get('t')
    if kind == 'inlineStr':
        return ''.join(node.text or '' for node in cell.iter(f'{_SOP_SSML}t')).strip()
    if kind == 's':
        value = cell.findtext(f'{_SOP_SSML}v')
        try:
            return shared[int(value)]
        except (TypeError, ValueError, IndexError):
            return ''
    value = cell.findtext(f'{_SOP_SSML}v')
    return (value or '').strip()

def _sop_col_index(ref):
    letters = ''.join(ch for ch in (ref or '') if ch.isalpha()).upper()
    number = 0
    for ch in letters:
        number = number * 26 + (ord(ch) - 64)
    return number

def _sop_xlsx_rows(raw):
    try:
        with zipfile.ZipFile(io.BytesIO(raw)) as archive:
            names = set(archive.namelist())
            shared = []
            if 'xl/sharedStrings.xml' in names:
                root = ET.fromstring(archive.read('xl/sharedStrings.xml'))
                for item in root.findall(f'{_SOP_SSML}si'):
                    shared.append(''.join(node.text or '' for node in item.iter(f'{_SOP_SSML}t')).strip())
            sheet_name = next((name for name in names if name.startswith('xl/worksheets/sheet') and name.endswith('.xml')), None)
            if not sheet_name:
                raise ValueError('sheet')
            sheet = ET.fromstring(archive.read(sheet_name))
    except Exception:
        raise HTTPException(400, 'Could not read the Excel file.') from None
    rows = []
    for row in sheet.findall(f'{_SOP_SSML}sheetData/{_SOP_SSML}row'):
        values = {}
        for cell in row.findall(f'{_SOP_SSML}c'):
            col = _sop_col_index(cell.attrib.get('r', ''))
            if not col:
                continue
            text = _sop_cell_text(cell, shared)
            if text:
                values[col] = text
        if values:
            rows.append(values)
    return rows

def _sop_row_text(values):
    return ' '.join(str(values.get(key) or '') for key in sorted(values))

def _sop_is_section(text):
    return bool(re.match(r'^\d+[\.\-\)]\s*\S', (text or '').strip()))

def _sop_looks_like_manual(rows):
    blob = ' '.join(_sop_row_text(row) for row in rows)
    markers = ('رقم الوثيقة', 'المرحلة الرئيسية', 'إجراء العمل القياسي', 'متطلبات السلامة', 'وصف المتطلب')
    return sum(1 for marker in markers if marker in blob) >= 2

def _sop_manual_from_rows(rows):
    if not rows or not _sop_looks_like_manual(rows):
        return None
    title = rows[0].get(1, '') if rows else ''
    subtitle = rows[1].get(1, '') if len(rows) > 1 else ''
    meta_heading = ''
    safety_heading = ''
    steps_heading = ''
    document_no = ''
    document_no_label = 'رقم الوثيقة:'
    equipment_name = ''
    equipment_name_label = 'اسم المعدة:'
    location = ''
    location_label = 'الموقع / القسم:'
    safety_headers = {
        'detail': 'المعايير والمواصفات التفصيلية',
        'description': 'وصف المتطلب',
        'category': 'الفئة',
    }
    steps_headers = {
        'action': 'الإجراء والخطوات التنفيذية',
        'standard': 'المعايير والقياسات المطلوبة',
        'notes': 'ملاحظات السلامة والجودة',
        'phase': 'المرحلة الرئيسية',
    }
    safety = []
    steps = []
    mode = 'meta'
    for values in rows[2:]:
        a = (values.get(1) or '').strip()
        c = (values.get(3) or '').strip()
        d = (values.get(4) or '').strip()
        e = (values.get(5) or '').strip()
        row_blob = _sop_row_text(values)
        if _sop_is_section(a):
            if a.startswith('1') or 'معلومات الوثيقة' in a:
                meta_heading = a
                mode = 'meta'
                continue
            if a.startswith('2') or 'متطلبات السلامة' in a or 'LOTO' in a:
                safety_heading = a
                mode = 'safety_header'
                continue
            if a.startswith('3') or 'خطوات' in a:
                steps_heading = a
                mode = 'steps_header'
                continue
        if mode == 'meta':
            label = d.rstrip(':').strip()
            if any(marker in label for marker in _SOP_META_LABELS) or any(marker in d for marker in _SOP_META_LABELS):
                if 'وثيقة' in d:
                    document_no_label = d if d.endswith(':') else f'{d}:'
                    document_no = a
                elif 'اسم المعدة' in d or d.startswith('اسم'):
                    equipment_name_label = d if d.endswith(':') else f'{d}:'
                    equipment_name = a
                elif 'موقع' in d or 'قسم' in d:
                    location_label = d if d.endswith(':') else f'{d}:'
                    location = a
            continue
        if mode == 'safety_header':
            if any(marker in row_blob for marker in _SOP_SAFETY_MARKERS):
                if a:
                    safety_headers['detail'] = a
                if d:
                    safety_headers['description'] = d
                if e:
                    safety_headers['category'] = e
                mode = 'safety'
                continue
        if mode == 'safety':
            if any(marker in row_blob for marker in _SOP_STEP_MARKERS) and ('مرحلة' in row_blob or 'خطوات' in row_blob):
                if a:
                    steps_headers['action'] = a
                if c:
                    steps_headers['standard'] = c
                if d:
                    steps_headers['notes'] = d
                if e:
                    steps_headers['phase'] = e
                mode = 'steps'
                continue
            if a or d or e:
                safety.append({'detail': a, 'description': d, 'category': e})
            continue
        if mode == 'steps_header':
            if any(marker in row_blob for marker in _SOP_STEP_MARKERS):
                if a:
                    steps_headers['action'] = a
                if c:
                    steps_headers['standard'] = c
                if d:
                    steps_headers['notes'] = d
                if e:
                    steps_headers['phase'] = e
                mode = 'steps'
                continue
        if mode == 'steps' and (a or c or d or e):
            steps.append({'action': a, 'standard': c, 'notes': d, 'phase': e})
    if not (title or document_no or safety or steps):
        return None
    return {
        'layout': 'feed-mill-sop',
        'title': title,
        'subtitle': subtitle,
        'meta_heading': meta_heading or '1. معلومات الوثيقة والمعدة',
        'document_no': document_no,
        'document_no_label': document_no_label,
        'equipment_name': equipment_name,
        'equipment_name_label': equipment_name_label,
        'location': location,
        'location_label': location_label,
        'safety_heading': safety_heading or '2. متطلبات السلامة وإجراءات العزل (LOTO) والأدوات',
        'safety_headers': safety_headers,
        'safety': safety,
        'steps_heading': steps_heading or '3. خطوات الصيانة التفصيلية والمعايرة',
        'steps_headers': steps_headers,
        'steps': steps,
    }

def _sop_paragraphs_from_grid(rows):
    paragraphs = []
    started = False
    for values in rows:
        first = values.get(1, '')
        second = values.get(2, '')
        numbered = bool(re.fullmatch(r'\d{1,3}', first))
        if numbered and second:
            started = True
            paragraphs.append(second)
            continue
        if started:
            body = second or next((values[key] for key in sorted(values) if key > 1), '')
            if body:
                paragraphs.append(body)
            continue
        if len(values) == 1 and first and first.lower() not in _SOP_SKIP_LABELS and not numbered:
            paragraphs.append(first)
    return paragraphs

def _sop_paragraphs_from_text(raw, filename):
    try:
        text = raw.decode('utf-8-sig')
    except UnicodeDecodeError:
        text = raw.decode('cp1256', errors='ignore')
    name = (filename or '').lower()
    if name.endswith('.csv'):
        blocks = []
        for line in text.splitlines():
            parts = [part.strip().strip('"') for part in re.split(r',(?=(?:[^"]*"[^"]*")*[^"]*$)', line)]
            parts = [part for part in parts if part]
            if not parts:
                continue
            if len(parts) == 1:
                blocks.append(parts[0])
            elif re.fullmatch(r'\d{1,3}', parts[0]):
                blocks.append(parts[1])
            else:
                blocks.append(parts[-1] if len(parts) > 1 else parts[0])
        return blocks
    chunks = [chunk.strip() for chunk in re.split(r'\n\s*\n', text) if chunk.strip()]
    if len(chunks) <= 1:
        chunks = [line.strip() for line in text.splitlines() if line.strip()]
    return chunks

def extract_sop_import(filename, raw):
    name = (filename or '').lower().strip()
    if not name.endswith('.xlsx'):
        raise HTTPException(400, 'Publish the SOP as an Excel (.xlsx) file.')
    rows = _sop_xlsx_rows(raw)
    manual = _sop_manual_from_rows(rows)
    if not manual:
        raise HTTPException(400, 'The Excel file must follow the SOP form layout.')
    paragraphs = [item.get('action') or item.get('phase') for item in manual.get('steps') or []]
    if not any(paragraphs):
        paragraphs = [manual.get('title') or 'SOP']
    return manual, _sop_clean_paragraphs(paragraphs, allow_empty=False)

def clear_sop_manual(db, equipment_id):
    db.query(SOPManual).filter_by(equipment_id=equipment_id).delete(synchronize_session=False)

def save_sop_manual(db, equipment_id, manual, filename):
    clear_sop_manual(db, equipment_id)
    if not manual:
        return None
    row = SOPManual(
        equipment_id=equipment_id,
        filename=(filename or '')[:255] or None,
        title=(manual.get('title') or '')[:300] or None,
        document=json.dumps(manual, ensure_ascii=False),
        updated_at=datetime.utcnow(),
    )
    db.add(row)
    return row

def replace_sop_paragraphs(db, equipment_id, cleaned, u, action='SAVE', manual=None, filename=None, commit=True):
    db.query(SOPParagraph).filter_by(equipment_id=equipment_id).delete(synchronize_session=False)
    for index, body in enumerate(cleaned, start=1):
        db.add(SOPParagraph(equipment_id=equipment_id, position=index, body=body))
    save_sop_manual(db, equipment_id, manual, filename)
    title = (manual or {}).get('title') if manual else None
    publish_equipment_sop(db, equipment_id, title, filename, u)
    audit(db, u, action, 'SOPParagraph', equipment_id, new={'count': len(cleaned), 'manual': bool(manual)})
    if commit:
        db.commit()
    rows = db.query(SOPParagraph).filter_by(equipment_id=equipment_id).order_by(SOPParagraph.position, SOPParagraph.id).all()
    stored = db.query(SOPManual).filter_by(equipment_id=equipment_id).first()
    return sop_paragraph_payload(equipment_id, rows, stored)

@app.put('/equipment/{equipment_id}/sop-paragraphs')
def save_sop_paragraphs(equipment_id:str, data:SOPParagraphSave, db:Session=Depends(get_db), u=Depends(role(*ENGINEER))):
    raise HTTPException(400, 'Publish one SOP per equipment by importing an Excel file.')

@app.post('/equipment/{equipment_id}/sop-paragraphs/import')
async def import_sop_paragraphs(
    equipment_id: str,
    file: UploadFile = File(...),
    db: Session = Depends(get_db),
    u=Depends(role(*ENGINEER)),
):
    if not db.query(Equipment).filter_by(equipment_id=equipment_id).first():
        raise HTTPException(404, 'Equipment not found')
    raw = await file.read(SOP_IMPORT_MAX_BYTES + 1)
    await file.close()
    if not raw:
        raise HTTPException(400, 'Choose a file to import.')
    if len(raw) > SOP_IMPORT_MAX_BYTES:
        raise HTTPException(400, 'The file must be smaller than 2 MB.')
    manual, cleaned = extract_sop_import(file.filename or '', raw)
    return replace_sop_paragraphs(
        db, equipment_id, cleaned, u, action='IMPORT',
        manual=manual,
        filename=file.filename or '',
    )

@app.post('/sops/publish-category')
async def publish_category_sop(
    category: str = Form(...),
    file: UploadFile = File(...),
    db: Session = Depends(get_db),
    u=Depends(role(*ENGINEER)),
):
    category = category.strip()
    if not category or len(category) > 100:
        raise HTTPException(400, 'Choose a valid equipment category.')
    canonical_category = db.query(Equipment.equipment_type).filter(func.lower(Equipment.equipment_type) == category.lower()).order_by(Equipment.equipment_type).first()
    if not canonical_category:
        raise HTTPException(404, 'No equipment was found in this category.')
    category = canonical_category[0].strip()
    raw = await file.read(SOP_IMPORT_MAX_BYTES + 1)
    await file.close()
    if not raw:
        raise HTTPException(400, 'Choose a file to import.')
    if len(raw) > SOP_IMPORT_MAX_BYTES:
        raise HTTPException(400, 'The file must be smaller than 2 MB.')
    manual, cleaned = extract_sop_import(file.filename or '', raw)
    manual = dict(manual or {})
    if not manual:
        manual['title'] = Path(file.filename or '').stem or 'Standard operating procedure'
        manual['paragraphs'] = cleaned
    try:
        row = db.query(SOPCategoryManual).filter(func.lower(SOPCategoryManual.category) == category.lower()).first()
        if row is None:
            row = SOPCategoryManual(category=category)
            db.add(row)
        row.filename = (file.filename or '')[:255] or None
        row.title = (manual.get('title') or '')[:300] or None
        row.revision = row.revision or '01'
        row.effective_date = row.effective_date or date.today()
        row.status = 'Published'
        row.document = json.dumps(manual, ensure_ascii=False)
        row.updated_at = datetime.utcnow()
        audit(db, u, 'PUBLISH', 'SOPCategory', category, new={'title': row.title, 'filename': row.filename})
        db.commit()
    except Exception:
        db.rollback()
        raise
    return {'published': True, 'category': category}

@app.post('/sops/publish-equipment')
async def publish_equipment_sop_file(
    equipment_id: str = Form(...),
    file: UploadFile = File(...),
    db: Session = Depends(get_db),
    u=Depends(role(*ENGINEER)),
):
    equipment = db.query(Equipment).filter_by(equipment_id=equipment_id).first()
    if not equipment:
        raise HTTPException(404, 'Equipment not found')
    raw = await file.read(SOP_IMPORT_MAX_BYTES + 1)
    await file.close()
    if not raw:
        raise HTTPException(400, 'Choose a file to import.')
    if len(raw) > SOP_IMPORT_MAX_BYTES:
        raise HTTPException(400, 'The file must be smaller than 2 MB.')
    manual, cleaned = extract_sop_import(file.filename or '', raw)
    manual = dict(manual or {})
    if not manual:
        manual['title'] = Path(file.filename or '').stem or 'Standard operating procedure'
        manual['paragraphs'] = cleaned
    try:
        row = db.query(SOPEquipmentManual).filter_by(equipment_id=equipment_id).first()
        if row is None:
            row = SOPEquipmentManual(equipment_id=equipment_id)
            db.add(row)
        row.filename = (file.filename or '')[:255] or None
        row.title = (manual.get('title') or '')[:300] or None
        row.revision = (manual.get('revision') or row.revision or '01')[:30]
        row.effective_date = row.effective_date or date.today()
        row.status = 'Published'
        row.document = json.dumps(manual, ensure_ascii=False)
        row.updated_at = datetime.utcnow()
        publish_equipment_sop(db, equipment_id, row.title, row.filename, u)
        audit(db, u, 'PUBLISH', 'SOPEquipment', equipment_id, new={'title': row.title, 'filename': row.filename})
        db.commit()
    except Exception:
        db.rollback()
        raise
    return {'published': True, 'equipment_id': equipment_id}

@app.delete('/equipment/{equipment_id}/sop')
def delete_equipment_sop(equipment_id: str, db: Session = Depends(get_db), u=Depends(role(*ENGINEER))):
    if not db.query(Equipment).filter_by(equipment_id=equipment_id).first():
        raise HTTPException(404, 'Equipment not found')
    equipment_manuals = db.query(SOPEquipmentManual).filter_by(equipment_id=equipment_id).count()
    manuals = db.query(SOPManual).filter_by(equipment_id=equipment_id).count()
    paragraphs = db.query(SOPParagraph).filter_by(equipment_id=equipment_id).count()
    sops = db.query(SOP).filter_by(equipment_id=equipment_id).count()
    if not equipment_manuals and not manuals and not paragraphs and not sops:
        raise HTTPException(404, 'SOP not found')
    db.query(SOPManual).filter_by(equipment_id=equipment_id).delete(synchronize_session=False)
    db.query(SOPEquipmentManual).filter_by(equipment_id=equipment_id).delete(synchronize_session=False)
    db.query(SOPParagraph).filter_by(equipment_id=equipment_id).delete(synchronize_session=False)
    db.query(SOP).filter_by(equipment_id=equipment_id).delete(synchronize_session=False)
    audit(db, u, 'DELETE', 'SOP', equipment_id, old={'manuals': manuals, 'paragraphs': paragraphs, 'sops': sops})
    db.commit()
    return {'ok': True, 'equipment_id': equipment_id}

def visible_to_technician(query, technician_id):
    """A technician sees a work order only when it was sent to that technician."""
    if not technician_id:
        return query.filter(WorkOrder.id == -1)
    linked = db_assignment_ids(query.session, technician_id)
    return query.filter(or_(WorkOrder.work_order_id.in_(linked), WorkOrder.assigned_technician_id == technician_id))

def db_assignment_ids(db, technician_id):
    return db.query(WorkOrderAssignment.work_order_id).filter(WorkOrderAssignment.technician_id == technician_id)

@app.get('/kpi')
def kpi_dashboard(
    plant_id: list[str] | None = Query(None),
    line_id: str | None = None,
    equipment_id: str | None = None,
    technician_id: str | None = None,
    date_from: date | None = None,
    date_to: date | None = None,
    db: Session = Depends(get_db),
    u=Depends(auth),
):
    if is_technician_account(u) and u.technician_id:
        technician_id = u.technician_id
    plants = [item for item in (plant_id or []) if (item or '').strip()]
    plant_filter = plants or None
    payload = compute_kpi(db, plant_filter, line_id or None, equipment_id or None, technician_id or None, date_from, date_to)
    period = payload.get('period') or {}
    start = date.fromisoformat(period['from']) if period.get('from') else date.today()
    end = date.fromisoformat(period['to']) if period.get('to') else date.today()
    payload['motor'] = motor_chart(db, plant_filter, line_id or None, equipment_id or None, start, end)
    return payload


@app.get('/kpi/work-day')
def get_kpi_work_day(db: Session = Depends(get_db), u=Depends(auth)):
    return work_day_status(db)


@app.put('/kpi/work-day')
def update_kpi_work_day(data: KpiWorkDayIn, db: Session = Depends(get_db), u=Depends(role(*ENGINEER))):
    if int(data.hours_per_day) not in (16, 24):
        raise HTTPException(400, 'Work day must be 16 or 24 hours')
    try:
        status = save_work_day(db, data.hours_per_day, username=getattr(u, 'username', None) or getattr(u, 'full_name', None))
    except ValueError as exc:
        raise HTTPException(409, str(exc)) from exc
    audit(db, u, 'UPDATE', 'KpiWorkDay', status['work_date'], new={'hours_per_day': status['hours_per_day']})
    db.commit()
    return status


@app.put('/kpi/targets')
def update_kpi_target(data: KpiTargetIn, db: Session = Depends(get_db), u=Depends(role(*ENGINEER))):
    metric = data.metric.strip()
    allowed = {
        'availability', 'mtbf', 'mttr', 'pm_compliance', 'downtime_h', 'pm_overdue',
        'planned_pm_pct', 'corrective_pct', 'preventive_pct', 'wo_schedule', 'wo_completion',
        'wo_overdue', 'failure_rate_1000h', 'backlog', 'emergency_to_routine', 'emergency_to_preventive',
        'utilization', 'reliability',
    }
    if metric not in allowed:
        raise HTTPException(400, 'Unknown KPI')
    row = save_kpi_target(
        db, metric, data.target_value,
        data.plant_id or None, data.line_id or None, data.equipment_id or None,
    )
    return {'metric': row.metric, 'target_value': row.target_value}

@app.get('/work-orders',response_model=list[WOOut])
def work_orders(status:str|None=None,equipment_id:str|None=None,db:Session=Depends(get_db),u=Depends(auth)):
    release_due_corrective_orders(db)
    events = sync_preventive_dispatches(db)
    db.commit()
    if events:
        queue_engineer_pushes(events)
    expire_pending_assignments(db)
    q=db.query(WorkOrder)
    if status:q=q.filter(WorkOrder.status==status)
    if equipment_id:q=q.filter(WorkOrder.equipment_id==equipment_id)
    if is_technician_account(u):
        q = visible_to_technician(q, u.technician_id)
    return q.order_by(WorkOrder.id.desc()).all()
def _plan_cycle_days(plan):
    unit = {'Daily': 1, 'Weekly': 7, 'Monthly': 30, 'Annual': 365}.get(plan.frequency or 'Annual', 365)
    return unit * max(plan.frequency_value or 1, 1)

def consume_annual_plan(db, work_order, done_on):
    """Move a matching annual PM occurrence forward once the work is assigned."""
    plan = None
    if work_order.pm_id:
        linked = db.query(PMPlan).filter_by(pm_id=work_order.pm_id, active=True).first()
        if linked and linked.frequency == 'Annual':
            plan = linked
    if plan is None:
        query = db.query(PMPlan).filter(PMPlan.active == True, PMPlan.frequency == 'Annual')
        if work_order.equipment_id:
            query = query.filter(PMPlan.equipment_id == work_order.equipment_id)
        elif work_order.manual_equipment_code:
            query = query.filter(PMPlan.manual_equipment_code == work_order.manual_equipment_code)
        else:
            return None
        plan = query.order_by(PMPlan.next_due_date).first()
    if not plan:
        return None
    plan.last_pm_date = done_on
    plan.next_due_date = done_on + timedelta(days=_plan_cycle_days(plan))
    work_order.pm_id = plan.pm_id
    return plan

def _machine_record_fill_score(record: MachineRecord) -> tuple:
    """Prefer the daily-report copy of a log line over a thinner WO-only stub."""
    return (
        1 if record.daily_report_id else 0,
        1 if (record.action or record.description) else 0,
        1 if record.downtime_h is not None else 0,
        1 if record.spare_parts else 0,
        record.id or 0,
    )


def merge_machine_records_for_wo(db: Session, wo_id: str | None) -> MachineRecord | None:
    """Keep a single equipment-log row per work order; drop accidental duplicates."""
    if not wo_id:
        return None
    rows = (
        db.query(MachineRecord)
        .filter(MachineRecord.wo_id == wo_id)
        .order_by(MachineRecord.id.asc())
        .all()
    )
    if not rows:
        return None
    # A daily-report row represents one maintenance item. Never merge separate
    # report items just because they share a work order number.
    report_rows = [row for row in rows if row.daily_report_id is not None]
    if report_rows:
        keep = max(report_rows, key=_machine_record_fill_score)
        for extra in rows:
            if extra.daily_report_id is not None:
                continue
            same_context = (
                extra.equipment_id == keep.equipment_id
                and extra.record_date == keep.record_date
                and extra.record_type == keep.record_type
            )
            old_action = (extra.action or extra.description or '').strip()
            report_action = (keep.action or keep.description or '').strip()
            if not same_context or (old_action and report_action and old_action != report_action):
                continue
            for field in (
                'pm_id', 'technician_id', 'description', 'cause', 'action',
                'start_time', 'end_time', 'downtime_h', 'spare_parts',
            ):
                if getattr(keep, field) in (None, '') and getattr(extra, field) not in (None, ''):
                    setattr(keep, field, getattr(extra, field))
            db.delete(extra)
        db.flush()
        return keep
    keep = max(rows, key=_machine_record_fill_score)
    for extra in rows:
        if extra.id == keep.id:
            continue
        for field in (
            'daily_report_id', 'pm_id', 'technician_id', 'description', 'cause', 'action',
            'start_time', 'end_time', 'downtime_h', 'spare_parts', 'record_type', 'equipment_id',
            'record_date',
        ):
            if getattr(keep, field) in (None, '') and getattr(extra, field) not in (None, ''):
                setattr(keep, field, getattr(extra, field))
        db.delete(extra)
    db.flush()
    return keep


def collapse_duplicate_machine_logs(db: Session) -> int:
    """One-time / startup cleanup for duplicated equipment-log rows."""
    removed = 0
    wo_ids = [
        wo_id for (wo_id,) in db.query(MachineRecord.wo_id)
        .filter(MachineRecord.wo_id.isnot(None), MachineRecord.wo_id != '')
        .distinct()
        .all()
    ]
    for wo_id in wo_ids:
        before = db.query(MachineRecord).filter_by(wo_id=wo_id).count()
        merge_machine_records_for_wo(db, wo_id)
        after = db.query(MachineRecord).filter_by(wo_id=wo_id).count()
        removed += max(0, before - after)
    # Orphans: same machine/day/type/action as a WO-linked row, but without wo_id.
    linked = db.query(MachineRecord).filter(
        MachineRecord.wo_id.isnot(None), MachineRecord.wo_id != ''
    ).all()
    for keep in linked:
        action = (keep.action or keep.description or '').strip()
        q = db.query(MachineRecord).filter(
            MachineRecord.id != keep.id,
            MachineRecord.equipment_id == keep.equipment_id,
            MachineRecord.record_date == keep.record_date,
            MachineRecord.record_type == keep.record_type,
            (MachineRecord.wo_id.is_(None)) | (MachineRecord.wo_id == ''),
        )
        for orphan in q.all():
            orphan_action = (orphan.action or orphan.description or '').strip()
            if action and orphan_action and action != orphan_action:
                continue
            db.delete(orphan)
            removed += 1
    if removed:
        db.flush()
    return removed


def record_work_order_machine(db, work_order, technician_id, action=None, teammate_ids=None):
    """Write every submitted maintenance order to its equipment history."""
    existing = merge_machine_records_for_wo(db, work_order.work_order_id)
    if existing:
        if teammate_ids:
            names = technician_names(db, teammate_ids)
            existing.team_technician_ids = ','.join(teammate_ids)
            existing.team_technicians = ', '.join(names)
        existing.record_date = work_order.planned_date or date.today()
        existing.record_type = work_order.work_order_type
        existing.technician_id = technician_id
        existing.pm_id = work_order.pm_id
        existing.description = work_order.problem_description or work_order.work_description
        existing.cause = work_order.failure_cause or work_order.problem_description
        existing.action = action or work_order.corrective_action or work_order.work_description
        existing.start_time = work_order.start_time.time() if work_order.start_time else existing.start_time
        existing.end_time = work_order.end_time.time() if work_order.end_time else existing.end_time
        existing.downtime_h = work_order.downtime_h
        existing.spare_parts = work_order.parts_used
        return existing
    equipment_id = work_order.equipment_id or work_order.manual_equipment_code
    if not equipment_id:
        return None
    record = MachineRecord(
        equipment_id=equipment_id,
        record_date=work_order.planned_date or date.today(),
        record_type=work_order.work_order_type,
        wo_id=work_order.work_order_id,
        pm_id=work_order.pm_id,
        technician_id=technician_id,
        team_technician_ids=','.join(teammate_ids or []) or None,
        team_technicians=', '.join(technician_names(db, teammate_ids or [])) or None,
        description=work_order.problem_description or work_order.work_description,
        cause=work_order.failure_cause or work_order.problem_description,
        action=action or work_order.corrective_action or work_order.work_description,
        start_time=work_order.start_time.time() if work_order.start_time else None,
        end_time=work_order.end_time.time() if work_order.end_time else None,
        downtime_h=work_order.downtime_h,
        spare_parts=work_order.parts_used,
    )
    db.add(record)
    db.flush()
    return record

def current_assignees(db, work_order):
    rows = db.query(WorkOrderAssignment).filter_by(work_order_id=work_order.work_order_id).order_by(WorkOrderAssignment.id).all()
    ids = [row.technician_id for row in rows]
    if work_order.assigned_technician_id and work_order.assigned_technician_id not in ids:
        ids.insert(0, work_order.assigned_technician_id)
    return ids

def replace_assignees(db, work_order, technician_ids):
    cleaned = []
    for raw in technician_ids or []:
        technician_id = (raw or '').strip()
        if technician_id and technician_id not in cleaned:
            cleaned.append(technician_id)
    for technician_id in cleaned:
        if not db.query(Technician).filter_by(technician_id=technician_id).first():
            raise HTTPException(404, f'Technician not found: {technician_id}')
    existing = {
        row.technician_id: row
        for row in db.query(WorkOrderAssignment).filter_by(work_order_id=work_order.work_order_id).all()
    }
    previous = current_assignees(db, work_order)
    now = datetime.utcnow()
    for technician_id, row in list(existing.items()):
        if technician_id not in cleaned:
            db.delete(row)
    added = []
    for technician_id in cleaned:
        row = existing.get(technician_id)
        if row is None:
            db.add(WorkOrderAssignment(
                work_order_id=work_order.work_order_id,
                technician_id=technician_id,
                response='Pending',
                assigned_at=now,
            ))
            if technician_id not in previous:
                added.append(technician_id)
        elif row.response in ('Rejected', 'Overdue'):
            row.response = 'Pending'
            row.assigned_at = now
            row.responded_at = None
            added.append(technician_id)
    work_order.assigned_technician_id = cleaned[0] if cleaned else None
    db.flush()
    db.expire(work_order, ['assignments'])
    removed = [technician_id for technician_id in previous if technician_id not in cleaned]
    return added, removed

def resolve_equipment(db, code=None, name=None):
    """Find a system machine by its number or by its exact name."""
    typed_code = (code or '').strip()
    typed_name = (name or '').strip()
    for raw in (typed_code, typed_name):
        if not raw:
            continue
        head = raw.split('—')[0].split(' - ')[0].strip()
        if head and head != raw:
            found = db.query(Equipment).filter(func.lower(Equipment.equipment_id) == head.lower()).first()
            if found:
                return found
    if typed_code:
        found = db.query(Equipment).filter(func.lower(Equipment.equipment_id) == typed_code.lower()).first()
        if found:
            return found
    label = typed_name or typed_code
    if not label:
        return None
    named = db.query(Equipment).filter(func.lower(Equipment.name) == label.lower()).all()
    return named[0] if len(named) == 1 else None

def attach_known_equipment(db, work_order):
    """Link the order to the system machine when the engineer wrote its name or its number."""
    equipment = resolve_equipment(db, work_order.equipment_id or work_order.manual_equipment_code, work_order.manual_equipment_name)
    if equipment is None and work_order.equipment_id:
        equipment = resolve_equipment(db, None, work_order.equipment_id)
    if equipment is None:
        return None, None
    if work_order.equipment_id != equipment.equipment_id:
        work_order.equipment_id = equipment.equipment_id
    line = db.query(PlantLine).filter_by(line_id=equipment.line_id).first() if equipment.line_id else None
    return equipment, line

def write_equipment_on_report(db, work_order, item, report):
    """Copy the machine number, name, plant, and line onto the daily-report row."""
    equipment, line = attach_known_equipment(db, work_order)
    if equipment is None or item is None:
        return
    item.equipment_id = equipment.equipment_id
    item.equipment_code = equipment.equipment_id
    item.equipment_name = equipment.name
    item.is_manual_entry = False
    if equipment.plant_id:
        item.plant_id = equipment.plant_id
        if report is not None and not report.plant_id:
            report.plant_id = equipment.plant_id
    if equipment.line_id:
        item.line_id = equipment.line_id
    if line is not None and line.line_number is not None:
        item.entered_line_number = str(line.line_number)

def deliver_to_technician(db, actor, work_order, technician_id):
    """Copy the work order into one technician's own daily report."""
    today = date.today()
    report = db.query(DailyReport).filter(
        DailyReport.report_date == today,
        DailyReport.technician_id == technician_id,
        DailyReport.status.in_(('Draft', 'Returned')),
    ).order_by(DailyReport.id.desc()).first()
    if report is None:
        report_id = next_year_report_id(db, DailyReport, DailyReport.report_id, 'DR', today.year)
        report = DailyReport(report_id=report_id, report_date=today, technician_id=technician_id, status='Draft', work_order_id=work_order.work_order_id)
        db.add(report)
        db.flush()
    already = db.query(DailyReportItem).filter_by(report_id=report.id, wo_id=work_order.work_order_id).first()
    if already is not None:
        return
    equipment, line = attach_known_equipment(db, work_order)
    maintenance_type = work_order.work_order_type if work_order.work_order_type in MAINT_TYPES else 'Corrective'
    plant_id = equipment.plant_id if equipment else work_order.manual_plant_id
    if plant_id and not report.plant_id:
        report.plant_id = plant_id
    db.add(DailyReportItem(
        report_id=report.id,
        equipment_id=work_order.equipment_id or work_order.manual_equipment_code,
        equipment_code=work_order.equipment_id or work_order.manual_equipment_code,
        equipment_name=equipment.name if equipment else work_order.manual_equipment_name,
        plant_id=plant_id,
        line_id=equipment.line_id if equipment else work_order.manual_line_id,
        entered_line_number=str(line.line_number) if line and line.line_number is not None else None,
        is_manual_entry=equipment is None,
        maintenance_type=maintenance_type,
        failure_reason=work_order.problem_description or work_order.failure_cause,
        action_taken=work_order.corrective_action or work_order.work_description,
        maintenance_start=None,
        maintenance_end=None,
        wo_id=work_order.work_order_id,
        pm_id=work_order.pm_id,
        maintenance_completed=False,
    ))
    db.flush()
    saved = db.query(DailyReportItem).filter_by(report_id=report.id, wo_id=work_order.work_order_id).first()
    write_equipment_on_report(db, work_order, saved, report)
    if report.equipment_id is None:
        report.equipment_id = work_order.equipment_id or work_order.manual_equipment_code
    if report.finding is None:
        report.finding = work_order.problem_description
    audit(db, actor, 'ASSIGN', 'DailyReport', report.report_id, new={'work_order_id': work_order.work_order_id, 'technician_id': technician_id})
    account = db.query(User).filter(User.technician_id == technician_id, User.is_active == True).first()
    if account:
        notify(db, account.id, 'Work Order Assigned', f'{work_order.work_order_number or "Work order"} was added to your daily report. Enter the repair actions.', 'work_order', work_order.work_order_id)

def retract_assignment(db, work_order, technician_id):
    """Remove the work order from a technician's open report when they are unselected."""
    reports = db.query(DailyReport).filter(
        DailyReport.technician_id == technician_id,
        DailyReport.status.in_(('Draft', 'Returned')),
    ).all()
    for report in reports:
        item = db.query(DailyReportItem).filter_by(report_id=report.id, wo_id=work_order.work_order_id).first()
        if item:
            db.delete(item)
        if report.work_order_id == work_order.work_order_id:
            report.work_order_id = None

def refresh_work_order_response(db, work_order):
    """Overdue only when every assignee has rejected or let the 24 hours pass."""
    rows = db.query(WorkOrderAssignment).filter_by(work_order_id=work_order.work_order_id).all()
    if any(row.response == 'Accepted' for row in rows):
        if work_order.status == 'Overdue':
            work_order.status = 'In Progress'
        return
    if rows and all(row.response in ('Rejected', 'Overdue') for row in rows):
        if work_order.status not in ('Closed', 'Completed', 'Cancelled'):
            work_order.status = 'Overdue'
    elif work_order.status == 'Overdue' and any(row.response == 'Pending' for row in rows):
        work_order.status = 'Open'

def expire_pending_assignments(db):
    cutoff = datetime.utcnow() - timedelta(hours=24)
    rows = db.query(WorkOrderAssignment).filter(
        WorkOrderAssignment.response == 'Pending',
        WorkOrderAssignment.assigned_at.isnot(None),
        WorkOrderAssignment.assigned_at <= cutoff,
    ).all()
    if not rows:
        return
    touched = set()
    now = datetime.utcnow()
    for row in rows:
        row.response = 'Overdue'
        row.responded_at = now
        touched.add(row.work_order_id)
    for work_order_id in touched:
        order = db.query(WorkOrder).filter_by(work_order_id=work_order_id).first()
        if order:
            refresh_work_order_response(db, order)
    db.commit()

def release_other_technicians(db, work_order, technician_id):
    """The technician who accepts owns the order. Remove it from every other technician."""
    rows = db.query(WorkOrderAssignment).filter_by(work_order_id=work_order.work_order_id).all()
    teammate_ids, _names, _shift = work_order_team(db, work_order, technician_id, date.today())
    retained_team = set(teammate_ids)
    if any(row.response == 'Accepted' and row.technician_id != technician_id and row.technician_id not in retained_team for row in rows):
        raise HTTPException(409, 'Another technician already accepted this work order')
    for row in rows:
        if row.technician_id == technician_id or row.technician_id in retained_team:
            continue
        retract_assignment(db, work_order, row.technician_id)
        account = db.query(User).filter(User.technician_id == row.technician_id, User.is_active == True).first()
        if account:
            notify(db, account.id, 'Work Order Accepted', 'This work order was accepted by another technician and removed from your account.', 'work_order', work_order.work_order_id)
        db.delete(row)
    if work_order.assigned_technician_id and work_order.assigned_technician_id != technician_id:
        retract_assignment(db, work_order, work_order.assigned_technician_id)
    work_order.assigned_technician_id = technician_id

def commit_submitted_work(db, actor, work_order, technician_id, teammate_ids=None):
    """Finalize a technician-submitted order in the report and shared records."""
    issue_work_order_number(db, work_order)
    deliver_to_technician(db, actor, work_order, technician_id)
    if not work_order.records_committed:
        consume_annual_plan(db, work_order, date.today())
        record = record_work_order_machine(db, work_order, technician_id, action=work_order.corrective_action, teammate_ids=teammate_ids)
        report = db.query(DailyReport).filter(
            DailyReport.report_date == date.today(),
            DailyReport.technician_id == technician_id,
            DailyReport.status.in_(('Draft', 'Returned')),
        ).order_by(DailyReport.id.desc()).first()
        if record and report:
            record.daily_report_id = report.id
            record.team_technician_ids = ','.join(teammate_ids or []) or None
            record.team_technicians = ', '.join(technician_names(db, teammate_ids or [])) or None
        work_order.records_committed = True
    work_order.status = 'Completed'

def apply_assignment(db, actor, work_order, technician_ids, had_assignees):
    added, removed = replace_assignees(db, work_order, technician_ids)
    for technician_id in removed:
        retract_assignment(db, work_order, technician_id)
        clear_work_order_push(db, technician_id, work_order.work_order_id)
    for technician_id in added:
        account = db.query(User).filter(User.technician_id == technician_id, User.is_active == True).first()
        if account:
            reference = work_order.work_order_number or 'An unnumbered work order'
            notify(db, account.id, 'Work Order Assigned', f'{reference} is waiting for your acceptance. It becomes overdue if it is not accepted within 24 hours.', 'work_order', work_order.work_order_id)
    refresh_work_order_response(db, work_order)
    return added

def requested_assignees(data, payload):
    if 'assigned_technician_ids' in payload:
        payload.pop('assigned_technician_id', None)
        return payload.pop('assigned_technician_ids') or []
    if 'assigned_technician_id' in payload:
        single = payload.pop('assigned_technician_id')
        return [single] if single else []
    if getattr(data, 'assigned_technician_ids', None):
        return list(data.assigned_technician_ids)
    if getattr(data, 'assigned_technician_id', None):
        return [data.assigned_technician_id]
    return None

@app.post('/work-orders',response_model=WOOut)
def create_work_order(data:WOCreate,db:Session=Depends(get_db),u=Depends(role(*ENGINEER))):
    payload = data.model_dump(exclude={'work_order_id', 'assigned_technician_ids', 'assigned_technician_id'})
    equipment = resolve_equipment(db, data.equipment_id or data.manual_equipment_code, data.manual_equipment_name)
    if equipment is None and data.equipment_id:
        equipment = resolve_equipment(db, None, data.equipment_id)
    if equipment:
        payload['equipment_id'] = equipment.equipment_id
        payload['manual_equipment_code'] = None
        payload['manual_equipment_name'] = None
        payload['manual_plant_id'] = None
        payload['manual_line_id'] = None
    elif not payload.get('equipment_id') and not payload.get('manual_equipment_code'):
        raise HTTPException(400, 'This equipment was not found. Enter its name or number as saved in the system.')
    elif payload.get('equipment_id') and not db.query(Equipment).filter_by(equipment_id=payload['equipment_id']).first():
        raise HTTPException(404, 'Equipment not found')
    plant_id = equipment.plant_id if equipment else payload.get('manual_plant_id')
    year = (data.planned_date or date.today()).year
    payload.pop('closing_date', None)
    payload['status'] = 'Open'
    wid = draft_work_order_id()
    o=WorkOrder(work_order_id=wid,work_order_number=None,created_by=u.username,records_committed=False,**payload); db.add(o); db.flush()
    ids = list(data.assigned_technician_ids or [])
    if not ids and data.assigned_technician_id:
        ids = [data.assigned_technician_id]
    if ids:
        added = apply_assignment(db, u, o, ids, had_assignees=False)
    else:
        added = []
    audit(db,u,'CREATE','WorkOrder',wid,new=data.model_dump()); db.commit(); db.refresh(o)
    queue_work_order_pushes(added, o)
    return o

@app.post('/work-orders/from-activity', response_model=WOOut)
def issue_activity_work_order(data: ActivityWorkOrderCreate, db: Session = Depends(get_db), u=Depends(auth)):
    if not is_technician_account(u) or not u.technician_id:
        raise HTTPException(403, 'Only a technician can register this work order from the daily report')
    if data.maintenance_type not in ('Corrective', 'Emergency'):
        raise HTTPException(400, 'A work order is registered automatically for Corrective or Emergency work')
    code = (data.equipment_code or '').strip()
    if not code:
        raise HTTPException(400, 'Equipment code is required')
    equipment = db.query(Equipment).filter(func.lower(Equipment.equipment_id) == code.lower()).first()
    report = db.query(DailyReport).filter(
        DailyReport.report_date == date.today(),
        DailyReport.technician_id == u.technician_id,
        DailyReport.status.in_(('Draft', 'Returned')),
    ).order_by(DailyReport.id.desc()).first()
    if report is None:
        report = DailyReport(report_id='UNSAVED', report_date=date.today(), technician_id=u.technician_id, status='Draft')
    item = ReportItemCreate(
        equipment_id=equipment.equipment_id if equipment else code,
        equipment_code=equipment.equipment_id if equipment else code,
        equipment_name=equipment.name if equipment else (data.equipment_name or '').strip(),
        plant_id=equipment.plant_id if equipment else data.plant_id,
        line_id=equipment.line_id if equipment else data.line_id,
        is_manual_entry=equipment is None,
        maintenance_type=data.maintenance_type,
        failure_reason=data.failure_reason,
        action_taken=data.action_taken,
    )
    if item.is_manual_entry and not item.equipment_name:
        raise HTTPException(400, 'Enter the equipment name before registering this work order')
    work_order = issue_technician_work_order(db, u, item, report)
    db.commit()
    db.refresh(work_order)
    return work_order

@app.post('/work-orders/{wo_id}/release-activity')
def release_activity_work_order(wo_id: str, db: Session = Depends(get_db), u=Depends(auth)):
    """Drop a work order that was opened from a daily-report line and is not saved on a report yet."""
    if not is_technician_account(u):
        raise HTTPException(403, 'Only a technician can release this work order')
    order = db.query(WorkOrder).filter_by(work_order_id=wo_id).first()
    if not order:
        return {'released': False}
    if db.query(DailyReportItem).filter_by(wo_id=wo_id).first():
        return {'released': False}
    if not order_born_from_daily_report(db, order):
        return {'released': False}
    holder = db.query(DailyReport).filter(
        DailyReport.technician_id == u.technician_id,
        DailyReport.status.in_(('Draft', 'Returned')),
    ).order_by(DailyReport.id.desc()).first()
    if holder is None:
        holder = DailyReport(report_id='UNSAVED', report_date=date.today(), technician_id=u.technician_id or '', status='Draft')
    retire_activity_work_order(db, u, holder, wo_id)
    db.commit()
    return {'released': True}

def daily_parts_from_job(text):
    lines = []
    for raw in (text or '').splitlines():
        line = raw.strip()
        if not line:
            continue
        pieces = [part.strip() for part in line.split('|')]
        if len(pieces) >= 3 and pieces[2].startswith('No:'):
            name = '' if pieces[1] == '—' else pieces[1]
            number = pieces[2][3:].strip()
            if number == '—':
                number = ''
            if name or number:
                lines.append(f"{name or 'Part'} | No: {number or '—'} | Qty: —")
        else:
            lines.append(line)
    return '\n'.join(lines) or None

def sync_job_to_daily_report(db, actor, work_order, technician_id):
    """Copy the fault, repair, and spare parts into the technician's daily report."""
    deliver_to_technician(db, actor, work_order, technician_id)
    db.flush()
    report = db.query(DailyReport).filter(
        DailyReport.technician_id == technician_id,
        DailyReport.report_date == date.today(),
        DailyReport.status.in_(('Draft', 'Returned')),
    ).order_by(DailyReport.id.desc()).first()
    if report is None:
        return
    item = db.query(DailyReportItem).filter_by(report_id=report.id, wo_id=work_order.work_order_id).first()
    if item is None:
        return
    write_equipment_on_report(db, work_order, item, report)
    item.failure_reason = work_order.problem_description or work_order.failure_cause or item.failure_reason
    item.action_taken = work_order.corrective_action or work_order.work_description or item.action_taken
    item.maintenance_completed = True
    if item.action_taken:
        work_order.work_description = item.action_taken
        work_order.corrective_action = item.action_taken
    parts = daily_parts_from_job(work_order.parts_used)
    if not parts:
        return
    before_parts = spare_text_from_items(db.query(DailyReportItem).filter_by(report_id=report.id).all())
    item.spare_parts = parts
    rows = db.query(DailyReportItem).filter_by(report_id=report.id).order_by(DailyReportItem.id).all()
    holder = next((row for row in rows if row.spare_parts), item)
    current = holder.spare_parts or ''
    extra = [line for line in parts.split('\n') if line and line not in current]
    if extra:
        holder.spare_parts = ('\n'.join(extra) if not current else current + '\n' + '\n'.join(extra)).strip()
    if holder is not item:
        item.spare_parts = holder.spare_parts
    apply_spare_stock(db, before_parts, spare_text_from_items(db.query(DailyReportItem).filter_by(report_id=report.id).all()))

def accept_saved_job(db, actor, work_order):
    """Finalize a job submitted by a technician (legacy Save button clients)."""
    technician_id = actor.technician_id
    row = db.query(WorkOrderAssignment).filter_by(
        work_order_id=work_order.work_order_id,
        technician_id=technician_id,
    ).first()
    if row is None:
        row = WorkOrderAssignment(
            work_order_id=work_order.work_order_id,
            technician_id=technician_id,
            response='Pending',
            assigned_at=datetime.utcnow(),
        )
        db.add(row)
        db.flush()
    if row.response == 'Rejected':
        raise HTTPException(409, 'This work order was already rejected')
    release_other_technicians(db, work_order, technician_id)
    row.response = 'Accepted'
    row.responded_at = row.responded_at or datetime.utcnow()
    work_order.status = 'In Progress'
    teammate_ids, teammate_names, scheduled_shift = work_order_team(db, work_order, technician_id, date.today())
    for teammate_id in teammate_ids:
        assignment = db.query(WorkOrderAssignment).filter_by(work_order_id=work_order.work_order_id, technician_id=teammate_id).first()
        if assignment is None:
            assignment = WorkOrderAssignment(work_order_id=work_order.work_order_id, technician_id=teammate_id, response='Accepted', assigned_at=datetime.utcnow(), responded_at=datetime.utcnow())
            db.add(assignment)
        else:
            assignment.response = 'Accepted'
            assignment.responded_at = assignment.responded_at or datetime.utcnow()
        account = db.query(User).filter(User.technician_id == teammate_id, User.is_active == True).first()
        if account and teammate_id != technician_id:
            notify(db, account.id, 'Work Order Team', 'Your shift teammate accepted this order. You were added to the work team.', 'work_order', work_order.work_order_id)
    if not (work_order.corrective_action or '').strip():
        raise HTTPException(400, 'Enter the repair action before submitting the work order')
    commit_submitted_work(db, actor, work_order, technician_id, teammate_ids=teammate_ids)
    sync_job_to_daily_report(db, actor, work_order, technician_id)
    plant = db.query(Equipment).filter_by(equipment_id=work_order.equipment_id).first() if work_order.equipment_id else None
    report = db.query(DailyReport).filter_by(report_date=date.today(), technician_id=technician_id).filter(DailyReport.status.in_(('Draft', 'Returned'))).order_by(DailyReport.id.desc()).first()
    if report:
        report.plant_id = report.plant_id or (plant.plant_id if plant else work_order.manual_plant_id)
        report.team_technician_ids = ','.join(teammate_ids) or None
        report.team_technicians = ', '.join(teammate_names) or None
        if not report.shift and scheduled_shift:
            report.shift = canonical_shift_label(scheduled_shift)
        record = db.query(MachineRecord).filter_by(wo_id=work_order.work_order_id).first()
        if record:
            record.daily_report_id = report.id
            record.team_technician_ids = report.team_technician_ids
            record.team_technicians = report.team_technicians

def plant_now():
    """The mill clock in Asia/Baghdad, so an approval after midnight is the right day."""
    return datetime.now(timezone(timedelta(hours=3))).replace(tzinfo=None)

@app.put('/work-orders/{wo_id}',response_model=WOOut)
def update_work_order(wo_id:str,data:WOUpdate,db:Session=Depends(get_db),u=Depends(auth)):
    o=db.query(WorkOrder).filter_by(work_order_id=wo_id).first()
    if not o: raise HTTPException(404,'Work Order not found')
    if is_technician_account(u) and u.technician_id not in current_assignees(db, o):
        raise HTTPException(403, 'This work order is not assigned to you')
    payload=data.model_dump(exclude_unset=True)
    payload.pop('closing_date', None)
    if is_technician_account(u):
        allowed={'status','start_time','end_time','downtime_h','labor_hours','failure_mode','failure_cause','corrective_action','result','verification','parts_used'}
        if set(payload)-allowed: raise HTTPException(403,'Technician cannot modify this field')
        if payload.get('status')=='Closed': raise HTTPException(403,'Technician cannot close Work Order')
    elif u.role not in ENGINEER: raise HTTPException(403,'Read only account')
    if not o.work_order_number and not is_technician_account(u) and payload.get('status') in ('In Progress', 'On Hold', 'Completed', 'Closed'):
        raise HTTPException(409, 'The technician must accept this work order before it can be completed')
    had_assignees = bool(current_assignees(db, o))
    wanted = None
    if 'assigned_technician_ids' in payload or 'assigned_technician_id' in payload:
        wanted = requested_assignees(data, payload)
    old={k:getattr(o,k) for k in payload if hasattr(o,k)}
    for k,v in payload.items(): setattr(o,k,v)
    if o.status=='Closed':
        o.closed_by=u.username
        if not o.closing_date:
            o.closing_date=plant_now()
    added = []
    if wanted is not None:
        added = apply_assignment(db, u, o, wanted, had_assignees)
    if is_technician_account(u):
        accept_saved_job(db, u, o)
    audit(db,u,'UPDATE','WorkOrder',wo_id,old=old,new=data.model_dump(exclude_unset=True)); db.commit(); db.refresh(o)
    queue_work_order_pushes(added, o)
    return o

@app.post('/work-orders/{wo_id}/respond', response_model=WOOut)
def respond_work_order(wo_id: str, data: WORespond, db: Session = Depends(get_db), u=Depends(auth)):
    if not is_technician_account(u) or not u.technician_id:
        raise HTTPException(403, 'Only the assigned technician can accept or reject this work order')
    expire_pending_assignments(db)
    order = db.query(WorkOrder).filter_by(work_order_id=wo_id).first()
    if not order:
        raise HTTPException(404, 'Work Order not found')
    if u.technician_id not in current_assignees(db, order):
        raise HTTPException(403, 'This work order is not assigned to you')
    decision = (data.decision or '').strip()
    if decision not in ('Accepted', 'Rejected'):
        raise HTTPException(400, 'Decision must be Accepted or Rejected')
    row = db.query(WorkOrderAssignment).filter_by(work_order_id=order.work_order_id, technician_id=u.technician_id).first()
    if row is None:
        row = WorkOrderAssignment(work_order_id=order.work_order_id, technician_id=u.technician_id, response='Pending', assigned_at=datetime.utcnow())
        db.add(row)
        db.flush()
    if row.response != 'Pending':
        raise HTTPException(409, f'This work order is already {row.response}')
    row.response = decision
    row.responded_at = datetime.utcnow()
    if decision == 'Accepted':
        release_other_technicians(db, order, u.technician_id)
        row.response = 'Accepted'
        order.status = 'In Progress'
        teammate_ids, _names, _shift = work_order_team(db, order, u.technician_id, date.today())
        for teammate_id in teammate_ids:
            if teammate_id == u.technician_id:
                continue
            assignment = db.query(WorkOrderAssignment).filter_by(work_order_id=order.work_order_id, technician_id=teammate_id).first()
            if assignment is None:
                db.add(WorkOrderAssignment(work_order_id=order.work_order_id, technician_id=teammate_id, response='Accepted', assigned_at=datetime.utcnow(), responded_at=datetime.utcnow()))
            else:
                assignment.response = 'Accepted'
                assignment.responded_at = assignment.responded_at or datetime.utcnow()
    refresh_work_order_response(db, order)
    audit(db, u, decision.upper(), 'WorkOrder', wo_id, new={'technician_id': u.technician_id, 'decision': decision})
    db.commit()
    db.refresh(order)
    return order

@app.post('/work-orders/{wo_id}/submit', response_model=WOOut)
def submit_work_order(wo_id: str, data: WOUpdate, db: Session = Depends(get_db), u=Depends(auth)):
    if not is_technician_account(u) or not u.technician_id:
        raise HTTPException(403, 'Only the assigned technician can submit this work order')
    order = db.query(WorkOrder).filter_by(work_order_id=wo_id).first()
    if not order:
        raise HTTPException(404, 'Work Order not found')
    assignment = db.query(WorkOrderAssignment).filter_by(work_order_id=wo_id, technician_id=u.technician_id).first()
    if assignment is None or assignment.response != 'Accepted':
        raise HTTPException(409, 'Accept the work order before submitting it')
    if order.records_committed:
        raise HTTPException(409, 'This work order was already submitted')
    payload = data.model_dump(exclude_unset=True)
    allowed = {'start_time', 'end_time', 'downtime_h', 'labor_hours', 'failure_mode', 'failure_cause', 'corrective_action', 'result', 'verification', 'parts_used'}
    if set(payload) - allowed:
        raise HTTPException(403, 'Technician cannot modify this field')
    for key, value in payload.items():
        setattr(order, key, value)
    old = {'status': order.status, 'work_order_number': order.work_order_number}
    accept_saved_job(db, u, order)
    audit(db, u, 'SUBMIT', 'WorkOrder', wo_id, old=old, new={**payload, 'status': order.status, 'work_order_number': order.work_order_number})
    db.commit()
    db.refresh(order)
    return order

# Matching rules approved by project
# PM: same PM ID, open/non-closed WO.
# Corrective: equipment + corrective + failure/problem similarity among open WOs.
AUTO_WORK_ORDER_TYPES = {'Preventive', 'Corrective'}

def corrective_matches(db,item):
    equipment_filter = (
        WorkOrder.manual_equipment_code == item.equipment_code
        if item.is_manual_entry else WorkOrder.equipment_id == item.equipment_id
    )
    open_wos=db.query(WorkOrder).filter(equipment_filter,WorkOrder.work_order_type=='Corrective',WorkOrder.status.notin_(['Closed','Cancelled'])).all()
    text=(item.failure_reason or '').strip().lower()
    if not text:return open_wos
    exact=[w for w in open_wos if text in ((w.problem_description or '')+' '+(w.failure_cause or '')).lower()]
    return exact or open_wos


def ensure_preventive_pm(db, u, item, report):
    """Return the PM plan for a preventive report item.

    A preventive activity without a selected plan is an unplanned PM. It is
    retained in the annual PM schedule so future work can be planned instead
    of repeatedly treating the same activity as unplanned.
    """
    if item.pm_id:
        return db.query(PMPlan).filter_by(pm_id=item.pm_id).first()

    equipment_filter = (
        PMPlan.manual_equipment_code == item.equipment_code
        if item.is_manual_entry else PMPlan.equipment_id == item.equipment_id
    )
    pm = db.query(PMPlan).filter(
        equipment_filter,
        PMPlan.component_id == item.component_id,
        PMPlan.pm_type == 'Preventive',
        PMPlan.active == True,
    ).first()
    if pm:
        item.pm_id = pm.pm_id
        return pm

    sequence = db.query(PMPlan).filter(equipment_filter).count() + 1
    equipment_code = item.equipment_code or item.equipment_id
    pm_id = f'PM-{equipment_code}-{sequence:03d}'
    while db.query(PMPlan).filter_by(pm_id=pm_id).first():
        sequence += 1
        pm_id = f'PM-{equipment_code}-{sequence:03d}'

    pm = PMPlan(
        pm_id=pm_id,
        equipment_id=None if item.is_manual_entry else item.equipment_id,
        manual_equipment_code=equipment_code if item.is_manual_entry else None,
        manual_equipment_name=item.equipment_name if item.is_manual_entry else None,
        manual_plant_id=item.plant_id if item.is_manual_entry else None,
        manual_line_id=item.line_id if item.is_manual_entry else None,
        component_id=item.component_id,
        pm_type='Preventive',
        task=item.action_taken or 'Preventive maintenance recorded from Daily Report',
        frequency='Annual',
        frequency_value=1,
        last_pm_date=report.report_date,
        next_due_date=report.report_date + timedelta(days=365),
        active=True,
        added_unplanned=True,
        added_reason=f'Added from Daily Report {report.report_id}',
    )
    db.add(pm)
    db.flush()
    item.pm_id = pm.pm_id
    audit(
        db, u, 'AUTO_CREATE', 'PMPlan', pm_id,
        new={'source': 'Daily Report', 'report_id': report.report_id, 'unplanned': True},
    )
    return pm


def next_work_order_id(db, plant_id, year):
    """Issue FM12026-001: the plant code, the year, and that plant's own sequence."""
    plant = db.query(Plant).filter_by(plant_id=plant_id).first() if plant_id else None
    if plant is None:
        raise HTTPException(400, 'Select a plant before issuing the work order.')
    code = (plant.order_code or '').strip().upper()
    if not code:
        raise HTTPException(400, 'Set the work order code for this plant.')
    stem = f'{code}{int(year)}-'
    highest = 0
    for (work_order_id,) in db.query(WorkOrder.work_order_number).filter(WorkOrder.work_order_number.like(stem + '%')).all():
        if not work_order_id:
            continue
        tail = work_order_id[len(stem):]
        if tail.isdigit():
            highest = max(highest, int(tail))
    number = highest + 1
    while True:
        work_order_id = f'{stem}{number:03d}'
        if not db.query(WorkOrder).filter(or_(WorkOrder.work_order_number == work_order_id, WorkOrder.work_order_id == work_order_id)).first():
            return work_order_id
        number += 1

def draft_work_order_id():
    """Create an internal work-order key without reserving a visible serial number."""
    return f'DRAFT-{secrets.token_hex(12)}'

def issue_work_order_number(db, order):
    """Assign a plant sequence number only when the technician submits completed work."""
    if order.work_order_number:
        return order.work_order_number
    equipment = db.query(Equipment).filter_by(equipment_id=order.equipment_id).first() if order.equipment_id else None
    plant_id = (equipment.plant_id if equipment else None) or order.manual_plant_id
    year = (order.planned_date or order.request_date or date.today()).year
    order.work_order_number = next_work_order_id(db, plant_id, year)
    return order.work_order_number

def issue_technician_work_order(db, actor, item, report):
    """Register a unique High work order for corrective or emergency work and write the related records."""
    plant_id = item.plant_id
    if not item.is_manual_entry and item.equipment_id:
        found = db.query(Equipment).filter_by(equipment_id=item.equipment_id).first()
        if found and found.plant_id:
            plant_id = found.plant_id
    work_order_id = next_work_order_id(db, plant_id, report.report_date.year)
    now = datetime.utcnow()
    work_order = WorkOrder(
        work_order_id=work_order_id,
        work_order_number=work_order_id,
        work_order_type=item.maintenance_type,
        equipment_id=None if item.is_manual_entry else item.equipment_id,
        manual_equipment_code=item.equipment_code if item.is_manual_entry else None,
        manual_equipment_name=item.equipment_name if item.is_manual_entry else None,
        manual_plant_id=item.plant_id if item.is_manual_entry else None,
        manual_line_id=item.line_id if item.is_manual_entry else None,
        component_id=item.component_id,
        pm_id=item.pm_id,
        priority='High',
        status='In Progress',
        problem_description=item.failure_reason,
        work_description=item.action_taken,
        corrective_action=item.action_taken,
        planned_date=report.report_date,
        assigned_technician_id=report.technician_id,
        created_by='SYSTEM',
        records_committed=True,
    )
    if item.maintenance_start is not None:
        work_order.start_time = datetime.combine(report.report_date, item.maintenance_start)
    if item.maintenance_end is not None:
        work_order.end_time = datetime.combine(report.report_date, item.maintenance_end)
    if item.downtime_h is not None:
        work_order.downtime_h = item.downtime_h
    db.add(work_order)
    db.flush()
    db.add(WorkOrderAssignment(
        work_order_id=work_order_id,
        technician_id=report.technician_id,
        response='Accepted',
        assigned_at=now,
        responded_at=now,
    ))
    consume_annual_plan(db, work_order, report.report_date)
    # Equipment log is written once by upsert_machine_log_from_daily_item after this WO is linked.
    audit(db, actor, 'AUTO_CREATE', 'WorkOrder', work_order_id, new={'source': 'Daily Report', 'report_id': report.report_id, 'priority': 'High'})
    return work_order

def get_or_create_wo(db,u,item,report):
    def report_committed(order):
        if not order.work_order_number:
            issue_work_order_number(db, order)
        order.records_committed = True
        return order

    # A report may be linked to an already-issued WO. It is linked but never
    # recreated, regardless of the maintenance type.
    if item.wo_id:
        w = db.query(WorkOrder).filter_by(work_order_id=item.wo_id).first()
        if not w:
            raise HTTPException(404, f'Work Order not found: {item.wo_id}')
        linked_equipment_code = (
            w.manual_equipment_code if item.is_manual_entry else w.equipment_id
        )
        expected_equipment_code = item.equipment_code if item.is_manual_entry else item.equipment_id
        if linked_equipment_code != expected_equipment_code:
            raise HTTPException(400, 'Work Order does not belong to this equipment')
        report_committed(w)
        return w, 'linked'

    # A technician's corrective or emergency entry is a High work order with its own number.
    if item.maintenance_type in ('Corrective', 'Emergency'):
        return issue_technician_work_order(db, u, item, report), 'created'

    # Inspection, routine, and lubrication stay on the report without a new work order.
    if item.maintenance_type not in AUTO_WORK_ORDER_TYPES:
        return None, 'not_required'

    if item.maintenance_type=='Preventive':
        ensure_preventive_pm(db, u, item, report)
        w=db.query(WorkOrder).filter(WorkOrder.pm_id==item.pm_id,WorkOrder.status.notin_(['Closed','Cancelled'])).first()
        if w:return report_committed(w),'matched'
    if item.maintenance_type=='Corrective':
        matches=corrective_matches(db,item)
        if len(matches)==1:return report_committed(matches[0]),'matched'
        if len(matches)>1:return None,'review'
    plant_id = item.plant_id
    if not item.is_manual_entry and item.equipment_id:
        found = db.query(Equipment).filter_by(equipment_id=item.equipment_id).first()
        if found and found.plant_id:
            plant_id = found.plant_id
    wid = next_work_order_id(db, plant_id, report.report_date.year)
    w=WorkOrder(work_order_id=wid,work_order_number=wid,records_committed=True,work_order_type=item.maintenance_type,equipment_id=None if item.is_manual_entry else item.equipment_id,manual_equipment_code=item.equipment_code if item.is_manual_entry else None,manual_equipment_name=item.equipment_name if item.is_manual_entry else None,manual_plant_id=item.plant_id if item.is_manual_entry else None,manual_line_id=item.line_id if item.is_manual_entry else None,component_id=item.component_id,pm_id=item.pm_id,priority='Medium',status='Open',problem_description=item.failure_reason,work_description=item.action_taken,planned_date=report.report_date,created_by='SYSTEM')
    db.add(w); db.flush(); audit(db,u,'AUTO_CREATE','WorkOrder',wid,new={'source':'Daily Report','report_id':report.report_id})
    return w,'created'

REPORT_ORDER_TYPES = {'Corrective', 'Emergency'}

def order_born_from_daily_report(db, order):
    """True when this work order was opened because a daily-report line was corrective or emergency."""
    if not order or order.created_by != 'SYSTEM':
        return False
    rows = db.query(AuditTrail).filter(
        AuditTrail.entity == 'WorkOrder',
        AuditTrail.entity_id == order.work_order_id,
        AuditTrail.action == 'AUTO_CREATE',
    ).all()
    return any('Daily Report' in (row.new_value or '') for row in rows)

def retire_activity_work_order(db, user, report, order_id, new_type=None):
    """Remove a report-born work order once the activity no longer needs one."""
    if not order_id:
        return False
    if db.query(DailyReportItem).filter(DailyReportItem.wo_id == order_id).first():
        return False
    order = db.query(WorkOrder).filter_by(work_order_id=order_id).first()
    if not order or not order_born_from_daily_report(db, order):
        return False
    db.query(WorkOrderAssignment).filter_by(work_order_id=order_id).delete(synchronize_session=False)
    db.expire(order, ['assignments'])
    db.query(Measurement).filter_by(work_order_id=order_id).delete(synchronize_session=False)
    db.query(PartUsed).filter_by(work_order_id=order_id).delete(synchronize_session=False)
    db.query(AnnualPMDayTask).filter_by(work_order_id=order_id).update(
        {AnnualPMDayTask.work_order_id: None}, synchronize_session=False,
    )
    db.query(LubricationLine).filter_by(work_order_id=order_id).update(
        {LubricationLine.work_order_id: None}, synchronize_session=False,
    )
    db.query(DailyReport).filter(DailyReport.work_order_id == order_id).update(
        {DailyReport.work_order_id: None}, synchronize_session=False,
    )
    records = db.query(MachineRecord).filter_by(wo_id=order_id).all()
    for record in records:
        if record.daily_report_id:
            record.wo_id = None
            if new_type and record.daily_report_id == report.id:
                record.record_type = new_type
        else:
            db.delete(record)
    db.query(Notification).filter(
        Notification.kind == 'work_order',
        Notification.related_id == order_id,
    ).delete(synchronize_session=False)
    db.delete(order)
    audit(
        db, user, 'DELETE', 'WorkOrder', order_id,
        old={'report_id': report.report_id, 'reason': 'Maintenance type no longer requires a work order'},
    )
    return True

# ---------------------------------------------------------------------------
# Daily Report
# ---------------------------------------------------------------------------

def _time_to_hours(t: time | None) -> float | None:
    if t is None:
        return None
    return t.hour + t.minute / 60 + t.second / 3600


def calculate_downtime(start: time | None, end: time | None) -> float | None:
    """Return downtime in decimal hours. Supports an interval crossing midnight."""
    if start is None or end is None:
        return None
    start_h = _time_to_hours(start)
    end_h = _time_to_hours(end)
    if start_h is None or end_h is None:
        return None
    delta = end_h - start_h
    if delta < 0:
        delta += 24
    return round(delta, 4)

MAINT_TYPES = {
    "Preventive",
    "Corrective",
    "Routine",
    "Inspection",
    "Lubrication",
    "Emergency",
    "Motor condition",
}
def machine_log_spare_parts(db: Session, equipment_id: str, report_parts: str | None) -> str | None:
    """Keep only catalog parts linked to this equipment in its maintenance log."""
    if not equipment_id or not report_parts:
        return None

    from .spare_parts_import import normalize_part_number

    linked_part_ids = {
        row.part_id
        for row in db.query(SparePartEquipment.part_id)
        .filter(SparePartEquipment.equipment_id == equipment_id)
        .all()
    }
    if not linked_part_ids:
        return None

    linked_parts = db.query(SparePart).filter(SparePart.part_id.in_(linked_part_ids)).all()
    by_number = {
        normalize_part_number(part.part_number).casefold(): part
        for part in linked_parts
        if normalize_part_number(part.part_number)
    }
    matched_lines = []
    for raw_line in str(report_parts).splitlines():
        fields = [field.strip() for field in raw_line.split('|')]
        part_number = ''
        quantity = ''
        for field in fields:
            key, separator, value = field.partition(':')
            if not separator:
                continue
            if key.strip().casefold() == 'no':
                part_number = value.strip()
            elif key.strip().casefold() == 'qty':
                quantity = value.strip()

        normalized_number = normalize_part_number(part_number).casefold()
        part = by_number.get(normalized_number) if normalized_number else None
        if not part:
            continue

        safe_name = (part.name or '').replace('|', ' ').strip()
        safe_number = (part.part_number or '').replace('|', ' ').strip()
        safe_quantity = (quantity or '—').replace('|', ' ').strip()
        matched_lines.append(
            f'{len(matched_lines) + 1} | {safe_name} | No: {safe_number} | Qty: {safe_quantity}'
        )
    return '\n'.join(matched_lines) or None


def upsert_machine_log_from_daily_item(db: Session, report, row):
    """Write one daily-report activity into the equipment maintenance log."""
    kind = (getattr(row, 'maintenance_type', None) or '').strip()
    # Daily report items are the source of truth. Preserve any non-empty type
    # accepted by historical data, including labels added after this release.
    if not kind:
        return None
    # Older report items can contain a stale equipment_id while equipment_code
    # still has the displayed machine number. Prefer a registered, plant/line
    # match from either value so the maintenance entry lands on the right log.
    candidates = [
        str(value or '').strip()
        for value in (getattr(row, 'equipment_id', None), getattr(row, 'equipment_code', None))
        if str(value or '').strip()
    ]
    equipment_id = ''
    for candidate in candidates:
        matches = db.query(Equipment).filter(
            func.lower(Equipment.equipment_id) == candidate.lower()
        ).all()
        if not matches:
            continue
        plant_id = getattr(row, 'plant_id', None) or getattr(report, 'plant_id', None)
        line_id = getattr(row, 'line_id', None)
        plant_matches = [equipment for equipment in matches if not plant_id or equipment.plant_id == plant_id]
        scoped_matches = [equipment for equipment in plant_matches if not line_id or equipment.line_id == line_id]

        # Legacy reports may retain an obsolete line_id while preserving the
        # line number the technician selected. Resolve that number in the
        # report's plant before giving up on the equipment match.
        if not scoped_matches and plant_id and getattr(row, 'entered_line_number', None):
            line = db.query(PlantLine).filter(
                PlantLine.plant_id == plant_id,
                func.lower(PlantLine.line_number) == str(row.entered_line_number).strip().lower(),
            ).first()
            if line:
                scoped_matches = [equipment for equipment in plant_matches if equipment.line_id == line.line_id]

        if len(scoped_matches) == 1:
            equipment_id = scoped_matches[0].equipment_id
            break
        # If only one machine uses the entered code in the report's plant,
        # its line metadata may be stale but its equipment identity is clear.
        if not scoped_matches and len(plant_matches) == 1:
            equipment_id = plant_matches[0].equipment_id
            break
        if not plant_id and len(matches) == 1:
            equipment_id = matches[0].equipment_id
            break
    if not equipment_id:
        return None
    wo_id = (getattr(row, 'wo_id', None) or '').strip() or None
    item_id = getattr(row, 'id', None)
    record = None
    if item_id:
        record = (
            db.query(MachineRecord)
            .filter(MachineRecord.daily_report_item_id == item_id)
            .order_by(MachineRecord.id.asc())
            .first()
        )
    if record is None and report.id:
        # Adopt a legacy report row once, then bind future syncs to the item id.
        record = (
            db.query(MachineRecord)
            .filter(
                MachineRecord.daily_report_id == report.id,
                MachineRecord.equipment_id == equipment_id,
                MachineRecord.record_date == report.report_date,
                MachineRecord.record_type == kind,
                MachineRecord.daily_report_item_id.is_(None),
            )
            .order_by(MachineRecord.id.asc())
            .first()
        )
    if record is None and wo_id:
        # Reuse only a matching WO-only stub; never take over another report item.
        record = (
            db.query(MachineRecord)
            .filter(
                MachineRecord.wo_id == wo_id,
                MachineRecord.equipment_id == equipment_id,
                MachineRecord.record_date == report.report_date,
                MachineRecord.record_type == kind,
                MachineRecord.daily_report_id.is_(None),
                MachineRecord.daily_report_item_id.is_(None),
            )
            .order_by(MachineRecord.id.asc())
            .first()
        )
    if record is None:
        record = MachineRecord(
            equipment_id=equipment_id,
            record_date=report.report_date,
            record_type=kind,
        )
        db.add(record)
    record.equipment_id = equipment_id
    record.record_date = report.report_date
    record.record_type = kind
    record.daily_report_id = report.id
    record.daily_report_item_id = item_id
    record.wo_id = wo_id
    record.pm_id = getattr(row, 'pm_id', None)
    record.technician_id = report.technician_id
    record.team_technician_ids = report.team_technician_ids
    record.team_technicians = report.team_technicians
    record.description = getattr(row, 'action_taken', None)
    record.cause = getattr(row, 'failure_reason', None)
    record.action = getattr(row, 'action_taken', None)
    record.start_time = getattr(row, 'maintenance_start', None)
    record.end_time = getattr(row, 'maintenance_end', None)
    record.downtime_h = getattr(row, 'downtime_h', None)
    record.spare_parts = machine_log_spare_parts(
        db, equipment_id, getattr(row, 'spare_parts', None)
    )
    db.flush()
    return record


def sync_machine_log_from_daily_report(db: Session, report, items):
    """Keep the equipment log aligned with every activity on the daily report."""
    kept_ids = set()
    for row in items or []:
        record = upsert_machine_log_from_daily_item(db, report, row)
        if record is None:
            continue
        db.flush()
        if record.id:
            kept_ids.add(record.id)
    stale = db.query(MachineRecord).filter(MachineRecord.daily_report_id == report.id)
    if kept_ids:
        stale = stale.filter(~MachineRecord.id.in_(kept_ids))
    for record in stale.all():
        db.delete(record)
    return len(kept_ids)


def backfill_approved_daily_report_machine_logs(db: Session, report_id: str | None = None) -> dict:
    """Restore and refresh every valid equipment-log entry on approved reports."""
    repaired = 0
    failed = 0
    skipped = 0
    item_results = []
    reports_query = db.query(DailyReport).filter(DailyReport.status == 'Approved')
    if report_id:
        reports_query = reports_query.filter(DailyReport.report_id == report_id)
    reports = reports_query.all()
    for report in reports:
        items = db.query(DailyReportItem).filter_by(report_id=report.id).all()
        for item in items:
            kind = (getattr(item, 'maintenance_type', None) or '').strip()
            equipment_id = str(
                getattr(item, 'equipment_id', None)
                or getattr(item, 'equipment_code', None)
                or ''
            ).strip()
            if not kind or not equipment_id:
                skipped += 1
                if report_id:
                    item_results.append({
                        'item_id': item.id,
                        'equipment_id': equipment_id or None,
                        'maintenance_type': kind or None,
                        'result': 'skipped',
                        'reason': 'missing maintenance type or equipment number',
                    })
                continue
            try:
                # Isolate each report line. One malformed legacy row must not
                # prevent the remaining approved reports from being repaired.
                with db.begin_nested():
                    existing = db.query(MachineRecord).filter_by(
                        daily_report_item_id=item.id,
                    ).first()
                    if existing is None:
                        existing = db.query(MachineRecord).filter(
                            MachineRecord.daily_report_id == report.id,
                            MachineRecord.equipment_id == equipment_id,
                            MachineRecord.record_date == report.report_date,
                            MachineRecord.record_type == kind,
                            MachineRecord.daily_report_item_id.is_(None),
                        ).first()
                    record = upsert_machine_log_from_daily_item(db, report, item)
                    if record is None:
                        failed += 1
                        if report_id:
                            item_results.append({
                                'item_id': item.id,
                                'equipment_id': getattr(item, 'equipment_id', None),
                                'equipment_code': getattr(item, 'equipment_code', None),
                                'maintenance_type': kind,
                                'result': 'failed',
                                'reason': 'no unambiguous registered equipment match for report plant and line',
                            })
                        continue
                    db.flush()
                    if existing is None:
                        repaired += 1
                    if report_id:
                        item_results.append({
                            'item_id': item.id,
                            'equipment_id': getattr(item, 'equipment_id', None),
                            'equipment_code': getattr(item, 'equipment_code', None),
                            'maintenance_type': kind,
                            'result': 'added' if existing is None else 'updated',
                        })
            except Exception:
                failed += 1
                if report_id:
                    item_results.append({
                        'item_id': item.id,
                        'equipment_id': getattr(item, 'equipment_id', None),
                        'equipment_code': getattr(item, 'equipment_code', None),
                        'maintenance_type': kind,
                        'result': 'failed',
                    })
                logger.exception(
                    'Could not sync approved daily report item to machine log '
                    '(report_id=%s, item_id=%s, equipment_id=%s, type=%s)',
                    report.report_id, item.id, equipment_id, kind,
                )
    logger.info(
        'Approved daily report machine-log backfill finished: '
        '%s added, %s failed, %s approved reports scanned',
        repaired, failed, len(reports),
    )
    return {
        'added': repaired,
        'failed': failed,
        'skipped': skipped,
        'reports_scanned': len(reports),
        'items': item_results,
    }

def propose_unknown_equipment(db, report, item):
    """Keep an unregistered machine out of the plant register until an engineer approves it."""
    if not item.is_manual_entry:
        return
    code = (item.equipment_code or item.equipment_id or '').strip()
    name = (item.equipment_name or '').strip()
    if not code or not name:
        return
    if db.query(Equipment).filter(func.lower(Equipment.equipment_id) == code.lower()).first():
        return
    existing = db.query(PendingEquipment).filter(
        func.lower(PendingEquipment.equipment_code) == code.lower(),
        PendingEquipment.plant_id == item.plant_id,
        PendingEquipment.status == 'Pending',
    ).first()
    if existing:
        existing.equipment_name = name
        existing.line_id = item.line_id
        existing.line_number = item.entered_line_number
        existing.report_id = report.report_id
        existing.technician_id = report.technician_id
        return
    db.add(PendingEquipment(
        equipment_code=code,
        equipment_name=name,
        plant_id=item.plant_id or report.plant_id,
        line_id=item.line_id,
        line_number=item.entered_line_number,
        report_id=report.report_id,
        technician_id=report.technician_id,
        status='Pending',
    ))
    for engineer in db.query(User).filter(User.role.in_(list(ENGINEER)), User.is_active == True).all():
        notify(db, engineer.id, 'معدات جديدة', f'{code} — {name} was reported and is waiting for approval.', 'pending_equipment', code)
    schedule_engineer_push(
        db,
        kind='pending_equipment',
        ref=code,
        title='معدة جديدة بانتظار الموافقة',
        body=f'{code} — {name} وصلت من تقرير فني وتحتاج موافقتك.',
        url='/index.html#equipment',
    )

def validate_report_item(db: Session, item: ReportItemCreate, technician_id: str | None = None):
    if item.maintenance_type not in MAINT_TYPES:
        raise HTTPException(400, f'Invalid maintenance type: {item.maintenance_type}')

    equipment_code = (item.equipment_id or item.equipment_code or '').strip()
    if not equipment_code:
        raise HTTPException(400, 'Equipment code is required')
    registered = db.query(Equipment).filter(
        func.lower(Equipment.equipment_id) == equipment_code.lower()
    ).all()
    eq = None
    if registered:
        # Equipment codes may repeat across plants or lines. Resolve against
        # the instance selected in the report instead of taking an arbitrary row.
        eq = find_equipment(db, equipment_code, item.plant_id, item.line_id)
        if not eq:
            raise HTTPException(
                409,
                f'Equipment code {equipment_code} exists in more than one plant/line or not in the selected plant; select the correct plant and line'
            )
        # Canonical data wins whenever the equipment is registered.
        item.equipment_id = eq.equipment_id
        item.equipment_code = eq.equipment_id
        item.equipment_name = eq.name
        item.plant_id = eq.plant_id
        item.line_id = eq.line_id
        item.is_manual_entry = False
    else:
        if not item.equipment_name or not item.equipment_name.strip():
            raise HTTPException(400, f'Equipment {equipment_code} is not registered; enter its name for a manual report entry')
        item.equipment_id = equipment_code
        item.equipment_code = equipment_code
        item.equipment_name = item.equipment_name.strip()
        item.is_manual_entry = True
        if item.component_id or item.pm_id:
            raise HTTPException(400, 'Manual equipment entries cannot reference a component or existing PM plan')
    assert_technician_can_use_plant(db, technician_id, item.plant_id)

    if item.component_id:
        component = db.query(Component).filter_by(
            component_id=item.component_id,
            equipment_id=item.equipment_id
        ).first()
        if not component:
            raise HTTPException(404, f'Component not found for equipment: {item.component_id}')

    if item.pm_id:
        pm = db.query(PMPlan).filter_by(pm_id=item.pm_id).first()
        if not pm:
            raise HTTPException(404, f'PM not found: {item.pm_id}')

    # If downtime boundaries are supplied, the system owns the calculation.
    if item.downtime_start is not None and item.downtime_end is not None:
        item.downtime_h = calculate_downtime(
            item.downtime_start, item.downtime_end
        )
    elif item.downtime_h is not None and item.downtime_h < 0:
        raise HTTPException(400, 'Downtime cannot be negative')


def report_to_dict(r, items, db: Session):
    technician = db.query(Technician).filter_by(
        technician_id=r.technician_id
    ).first()
    report = {
        column.name: getattr(r, column.name)
        for column in r.__table__.columns
    }
    # A printed report identifies the person, never their user login or code.
    report['technician_code'] = r.technician_id
    team_names = [name.strip() for name in (r.team_technicians or '').split(',') if name.strip()]
    report['technician_name'] = ', '.join(([technician.name] if technician else []) + team_names) or None
    report['technician_id'] = technician.name if technician else None
    report['shift_window'] = None
    report_plant_id = r.plant_id
    if not report_plant_id:
        item_plants = {item.plant_id for item in items if item.plant_id}
        report_plant_id = next(iter(item_plants)) if len(item_plants) == 1 else None
    if report_plant_id and r.report_date and r.shift:
        raw_shift = str(r.shift)
        shift_key = ('Morning12' if raw_shift.startswith('Morning 12h') else
                     'Night12' if raw_shift.startswith('Night 12h') else
                     'Morning' if raw_shift.startswith('Morning') else
                     'Evening' if raw_shift.startswith('Evening') else
                     'Night' if raw_shift.startswith('Night') else None)
        if shift_key:
            normalized_week = normalize_schedule_week_start(r.report_date)
            window = work_shift_times_payload(db, normalized_week, report_plant_id).get(shift_key)
            if window:
                report['shift_window'] = window
    linked_ids = list({item.wo_id for item in items if item.wo_id})
    numbered_orders = {
        order.work_order_id: order.work_order_number
        for order in db.query(WorkOrder).filter(WorkOrder.work_order_id.in_(linked_ids)).all()
    } if linked_ids else {}
    item_data = []
    for item in items:
        row = as_dict(item)
        row['work_order_number'] = numbered_orders.get(item.wo_id)
        item_data.append(row)
    photos = db.query(DailyReportPhoto.id, DailyReportPhoto.position).filter_by(
        report_id=r.id
    ).order_by(DailyReportPhoto.position, DailyReportPhoto.id).all()
    return {
        'report': report,
        'items': item_data,
        'photos': [{'id': photo.id, 'position': photo.position} for photo in photos],
    }


MAX_REPORT_PHOTOS = 12
MAX_PHOTO_BYTES = 2_500_000


def image_media_type(raw: bytes) -> str | None:
    if raw.startswith(b'\xff\xd8\xff'):
        return 'image/jpeg'
    if raw.startswith(b'\x89PNG\r\n\x1a\n'):
        return 'image/png'
    if len(raw) >= 12 and raw[:4] == b'RIFF' and raw[8:12] == b'WEBP':
        return 'image/webp'
    return None


def load_daily_report(db: Session, report_id: str, u, edit: bool = False):
    report = db.query(DailyReport).filter_by(report_id=report_id).first()
    if not report:
        raise HTTPException(404, 'Daily Report not found')
    if is_technician_account(u):
        if not u.technician_id:
            raise HTTPException(403, 'Your account is not linked to a technician')
        if edit and report.technician_id != u.technician_id:
            raise HTTPException(403, 'You can only edit your own reports')
        if report.technician_id != u.technician_id and report.status not in ('Submitted', 'Approved', 'Returned'):
            raise HTTPException(403, 'You can only view reports that have been sent')
    if edit and (report.locked_at or report.status not in ('Draft', 'Returned')):
        raise HTTPException(409, f'Report cannot be edited while status is {report.status}')
    return report


@app.get('/daily-reports')
def list_reports(
    status: str | None = None,
    equipment_id: str | None = None,
    technician_id: str | None = None,
    db: Session = Depends(get_db),
    u=Depends(auth),
):
    q = db.query(DailyReport)
    if status:
        q = q.filter(DailyReport.status == status)
    if equipment_id:
        q = q.filter(DailyReport.equipment_id == equipment_id)

    # Technicians can read their own reports and reports sent by colleagues;
    # drafts from other technicians remain private. Only the owner can edit.
    if is_technician_account(u):
        if not u.technician_id:
            raise HTTPException(403, 'Your account is not linked to a technician')
        q = q.filter(or_(
            DailyReport.technician_id == u.technician_id,
            DailyReport.status.in_(('Submitted', 'Approved', 'Returned')),
        ))
    elif technician_id:
        q = q.filter(DailyReport.technician_id == technician_id)

    return q.order_by(
        DailyReport.report_date.desc(),
        DailyReport.id.desc()
    ).all()


@app.get('/daily-reports/{report_id}')
def get_report(
    report_id: str,
    db: Session = Depends(get_db),
    u=Depends(auth),
):
    r = load_daily_report(db, report_id, u)

    items = db.query(DailyReportItem).filter_by(report_id=r.id).all()
    return report_to_dict(r, items, db)


@app.get('/daily-reports/{report_id}/pdf')
def download_daily_report_pdf(
    report_id: str,
    db: Session = Depends(get_db),
    u=Depends(auth),
):
    report = load_daily_report(db, report_id, u)
    if report.status != 'Approved':
        raise HTTPException(409, 'Only approved reports can be exported.')

    items = db.query(DailyReportItem).filter_by(report_id=report.id).order_by(DailyReportItem.id).all()
    payload = report_to_dict(report, items, db)
    report_data = payload['report']
    item_data = payload['items']
    plants = {row.plant_id: row.name for row in db.query(Plant).all()}
    lines = {row.line_id: row for row in db.query(PlantLine).all()}
    form_no = form_number_map(db).get('daily') or 'DR'
    technician = report_data.get('technician_name') or '—'
    date_text = report.report_date.strftime('%d/%m/%Y') if report.report_date else '—'
    total_downtime = sum(float(row.get('downtime_h') or 0) for row in item_data)

    def safe(value, fallback='—'):
        text_value = str(value if value not in (None, '') else fallback)
        return html_escape(text_value, quote=True)

    def time_text(value):
        text_value = str(value or '').strip()
        return text_value[:5] if text_value else '—'

    def downtime_text(value):
        if value is None:
            return '—'
        hours = max(0.0, float(value or 0))
        whole = int(hours)
        minutes = round((hours - whole) * 60)
        if minutes == 60:
            whole += 1
            minutes = 0
        return f'{hours:.2f} h · {whole} h {minutes} min'

    rows_html = []
    for index, item in enumerate(item_data, 1):
        plant_id = item.get('plant_id') or report_data.get('plant_id')
        line = lines.get(item.get('line_id'))
        plant_label = plants.get(plant_id, plant_id or '')
        line_label = line.name if line else (item.get('entered_line_number') or '')
        equipment = '<div class="equipment"><strong>' + safe(item.get('equipment_code') or item.get('equipment_id')) + '</strong><span>' + safe(item.get('equipment_name')) + '</span><small>' + safe(plant_label) + (' · ' + safe(line_label, '') if line_label else '') + '</small></div>'
        actions = '<div class="actions"><strong>' + safe(item.get('failure_reason')) + '</strong><span>' + safe(item.get('action_taken')) + '</span></div>'
        rows_html.append(
            '<tr><td class="seq">' + str(index) + '</td><td>' + equipment + '</td><td>' + safe(item.get('maintenance_type')) + '</td><td>' + safe(item.get('work_order_number') or item.get('wo_id')) + '</td><td>' + actions + '</td><td>' + safe(time_text(item.get('downtime_start') or item.get('maintenance_start'))) + '</td><td>' + safe(time_text(item.get('downtime_end') or item.get('maintenance_end'))) + '</td><td>' + safe(downtime_text(item.get('downtime_h'))) + '</td></tr>'
        )
    while len(rows_html) < 6:
        index = len(rows_html) + 1
        rows_html.append('<tr class="empty"><td class="seq">' + str(index) + '</td><td></td><td></td><td></td><td></td><td></td><td></td><td></td></tr>')

    spare_parts = next((item.get('spare_parts') for item in item_data if item.get('spare_parts')), '') or ''
    part_rows = []
    for line_text in str(spare_parts).splitlines():
        columns = [part.strip() for part in line_text.split('|')]
        if any(columns):
            columns += [''] * (3 - len(columns))
            part_rows.append('<tr><td class="seq">' + str(len(part_rows) + 1) + '</td><td>' + safe(columns[0]) + '</td><td>' + safe(columns[1]) + '</td><td>' + safe(columns[2]) + '</td></tr>')
    while len(part_rows) < 3:
        part_rows.append('<tr class="empty"><td class="seq">' + str(len(part_rows) + 1) + '</td><td></td><td></td><td></td></tr>')

    logo_path = Path(__file__).resolve().parents[2] / 'web' / 'logo-rayan.png'
    logo_data = base64.b64encode(logo_path.read_bytes()).decode('ascii') if logo_path.is_file() else ''
    logo = f'<img class="logo" src="data:image/png;base64,{logo_data}" alt="RAYAN">' if logo_data else '<strong class="logo-text">RAYAN</strong>'
    photos = db.query(DailyReportPhoto).filter_by(report_id=report.id).order_by(DailyReportPhoto.position, DailyReportPhoto.id).all()
    photo_pages = ''.join(
        '<section class="photo-page"><img src="data:' + safe(photo.content_type, 'image/jpeg') + ';base64,' + base64.b64encode(photo.data).decode('ascii') + '" alt="Report photo"></section>'
        for photo in photos
    )

    html = f'''<!doctype html><html lang="en"><head><meta charset="utf-8"><style>
      @page {{ size:A4 landscape; margin:7mm; @bottom-left {{ content:"RAYAN CMMS · Mechanical Maintenance Department"; color:#64748b; font-size:7pt }} @bottom-right {{ content:"Page " counter(page) " of " counter(pages); color:#64748b; font-size:7pt }} }}
      * {{ box-sizing:border-box }} body {{ margin:0; color:#1c2d42; font-family:"Noto Naskh Arabic","DejaVu Sans",sans-serif; font-size:8pt }}
      .head {{ display:grid; grid-template-columns:52mm 1fr 54mm; gap:3mm; align-items:center; min-height:22mm; padding-bottom:2mm; border-bottom:1mm solid #102d49 }} .logo {{ width:48mm; max-height:17mm; object-fit:contain; object-position:left center }} .logo-text {{ color:#245b3a; font-size:22pt }}
      h1 {{ margin:0; text-align:center; color:#102d49; font-family:"DejaVu Sans",sans-serif; font-size:14pt }} .subtitle {{ margin:1mm 0 0; text-align:center; font-size:10pt }}
      .meta {{ border:1px solid #c7d3e1; border-collapse:collapse; width:100%; font-size:8pt }} .meta td {{ padding:1.2mm 2mm; border-bottom:1px solid #c7d3e1 }} .meta tr:last-child td {{ border-bottom:0 }} .meta td:first-child {{ width:20mm; color:#526681; font-weight:bold }} .meta td:last-child {{ text-align:right; font-weight:bold }}
      .summary {{ display:grid; grid-template-columns:1.2fr 1fr 1fr .95fr; margin:3mm 0; border:1px solid #c7d3e1; background:#f7f9fb }} .summary div {{ min-height:12mm; padding:1.5mm 3mm; border-right:1px solid #c7d3e1 }} .summary div:last-child {{ border-right:0 }} .summary span {{ display:block; margin-bottom:1mm; color:#62758e; font-size:7.5pt; font-weight:bold }} .summary strong {{ display:block; font-size:9pt }}
      h2 {{ margin:0 0 1.5mm; padding-left:2mm; border-left:1mm solid #d27635; color:#193149; font-size:9pt }} table {{ width:100%; border-collapse:collapse; table-layout:fixed }} thead {{ display:table-header-group }} tr {{ page-break-inside:avoid }} th,td {{ border:1px solid #c7d3e1; padding:1.2mm 1.5mm; vertical-align:middle; overflow-wrap:anywhere }} th {{ background:#102d49; color:#fff; text-align:center; font-size:7.5pt }} .activities th:nth-child(1) {{ width:5% }} .activities th:nth-child(2) {{ width:22% }} .activities th:nth-child(3) {{ width:11% }} .activities th:nth-child(4) {{ width:12% }} .activities th:nth-child(5) {{ width:27% }} .activities th:nth-child(6),.activities th:nth-child(7) {{ width:7.5% }} .activities th:nth-child(8) {{ width:8% }} .activities td {{ height:12.5mm; font-size:7.5pt }} .activities tbody tr:nth-child(even) {{ background:#f6f8fa }} .seq {{ text-align:center; font-weight:bold }} .equipment strong,.equipment span,.equipment small,.actions strong,.actions span {{ display:block }} .equipment strong,.actions strong {{ font-weight:bold }} .equipment small {{ margin-top:1mm; color:#51647d; font-size:7pt }}
      .bottom {{ display:grid; grid-template-columns:1.05fr 1fr; gap:4mm; margin-top:3mm; page-break-inside:avoid }} .bottom-card {{ min-width:0 }} .parts th {{ background:#e5ebf1; color:#24364c; text-align:left }} .parts td,.notes td {{ height:7mm; font-size:8pt }} .notes .body-note {{ height:20mm; vertical-align:top; font-size:9.5pt; font-weight:500; white-space:pre-wrap }} .notes .total {{ height:8mm; background:#f7f9fb; font-size:9pt; font-weight:bold }}
      .signatures {{ display:grid; grid-template-columns:1fr 1fr; margin-top:2mm; border:1px solid #c7d3e1; page-break-inside:avoid }} .signatures div {{ min-height:14mm; padding:2mm 3mm }} .signatures div+div {{ border-left:1px solid #c7d3e1 }} .signatures span {{ display:block; margin-bottom:1mm; color:#62758e; font-size:7.5pt; font-weight:bold }} .signatures strong {{ font-size:9pt }} .photo-page {{ page-break-before:always; height:196mm; display:flex; justify-content:center; align-items:center }} .photo-page img {{ max-width:100%; max-height:100%; object-fit:contain }}
    </style></head><body><header class="head">{logo}<div><h1>DAILY MAINTENANCE REPORT</h1><p class="subtitle" dir="rtl">تقرير الصيانة اليومي</p></div><table class="meta"><tr><td>Report No.:</td><td>{safe(report.report_id)}</td></tr><tr><td>Form No.:</td><td>{safe(form_no)}</td></tr><tr><td>Date:</td><td>{safe(date_text)}</td></tr></table></header>
    <section class="summary"><div><span>SHIFT / الوردية</span><strong>{safe(report.shift)}</strong></div><div><span>TOTAL JOBS / إجمالي الأعمال</span><strong>{len(item_data)} Activities</strong></div><div><span>TOTAL DOWNTIME (TDT)</span><strong>{total_downtime:.2f} h</strong></div><div><span>STATUS / الحالة</span><strong>{safe(report.status)}</strong></div></section>
    <section><h2>MAINTENANCE ACTIVITIES / الأعمال المنفذة</h2><table class="activities"><thead><tr><th>Seq.</th><th>Machine / Equipment</th><th>Type</th><th>Work Order</th><th>Repair Actions / إجراءات الصيانة</th><th>Start</th><th>End</th><th>Downtime</th></tr></thead><tbody>{''.join(rows_html)}</tbody></table></section>
    <div class="bottom"><section class="bottom-card"><h2>SPARE PARTS USED / قطع الغيار المستخدمة</h2><table class="parts"><thead><tr><th style="width:11%">No.</th><th style="width:48%">Part Description</th><th style="width:26%">Part No.</th><th style="width:15%">Qty</th></tr></thead><tbody>{''.join(part_rows)}</tbody></table></section><section class="bottom-card"><h2>GENERAL NOTES / الملاحظات العامة</h2><table class="notes"><tbody><tr><td class="body-note" dir="auto">{safe(report.general_notes)}</td></tr><tr><td class="total"><span>Total Downtime (TDT): {total_downtime:.2f} hrs</span><span dir="rtl">إجمالي وقت التوقف: {int(total_downtime)} ساعة و {round((total_downtime % 1) * 60)} دقيقة</span></td></tr></tbody></table></section></div>
    <section class="signatures"><div><span>TECHNICIAN'S NAME / اسم الفني</span><strong>{safe(technician)}</strong></div><div><span>APPROVED BY / المهندس المعتمد</span><strong>{safe(report.approved_by)}</strong></div></section>{photo_pages}</body></html>'''
    try:
        pdf_bytes = HTML(string=html).write_pdf()
    except Exception as error:
        logger.exception('Could not render daily report PDF %s', report_id)
        raise HTTPException(500, 'The report PDF could not be generated.') from error
    filename = f'RAYAN-CMMS-Daily-Report-{re.sub(r"[^A-Za-z0-9_-]", "-", report.report_id)}.pdf'
    return Response(
        content=pdf_bytes,
        media_type='application/pdf',
        headers={'Content-Disposition': f'attachment; filename="{filename}"'},
    )


@app.post('/daily-reports/{report_id}/photos')
async def add_daily_report_photo(
    report_id: str,
    file: UploadFile = File(...),
    db: Session = Depends(get_db),
    u=Depends(auth),
):
    report = load_daily_report(db, report_id, u, edit=True)
    count = db.query(DailyReportPhoto).filter_by(report_id=report.id).count()
    if count >= MAX_REPORT_PHOTOS:
        raise HTTPException(400, 'A report can hold 12 photos.')
    raw = await file.read(MAX_PHOTO_BYTES + 1)
    await file.close()
    if not raw:
        raise HTTPException(400, 'Choose an image file.')
    if len(raw) > MAX_PHOTO_BYTES:
        raise HTTPException(400, 'Each photo must be smaller than 2.5 MB.')
    media = image_media_type(raw)
    if not media:
        raise HTTPException(400, 'Choose an image file.')
    position = (db.query(func.max(DailyReportPhoto.position)).filter_by(report_id=report.id).scalar() or 0) + 1
    photo = DailyReportPhoto(report_id=report.id, position=position, content_type=media, data=raw)
    db.add(photo)
    db.flush()
    audit(db, u, 'UPDATE', 'DailyReport', report.report_id, new={'photo_id': photo.id})
    db.commit()
    return {'id': photo.id, 'position': photo.position}


@app.get('/daily-reports/{report_id}/photos/{photo_id}')
def get_daily_report_photo(
    report_id: str,
    photo_id: int,
    db: Session = Depends(get_db),
    u=Depends(auth),
):
    report = load_daily_report(db, report_id, u)
    photo = db.query(DailyReportPhoto).filter_by(id=photo_id, report_id=report.id).first()
    if not photo:
        raise HTTPException(404, 'Photo not found')
    return Response(content=bytes(photo.data), media_type=photo.content_type or 'image/jpeg')


@app.delete('/daily-reports/{report_id}/photos/{photo_id}')
def delete_daily_report_photo(
    report_id: str,
    photo_id: int,
    db: Session = Depends(get_db),
    u=Depends(auth),
):
    report = load_daily_report(db, report_id, u, edit=True)
    photo = db.query(DailyReportPhoto).filter_by(id=photo_id, report_id=report.id).first()
    if not photo:
        raise HTTPException(404, 'Photo not found')
    db.delete(photo)
    audit(db, u, 'UPDATE', 'DailyReport', report.report_id, new={'photo_removed': photo_id})
    db.commit()
    return {'ok': True}


@app.post('/daily-reports')
def create_report(
    data: DailyReportCreate,
    db: Session = Depends(get_db),
    u=Depends(auth),
):
    # Daily Report creation is a technician workflow.
    # Engineer/developer accounts can still create a report for controlled
    # administrative/testing purposes, but a technician can only create his own.
    if is_technician_account(u):
        if not u.technician_id:
            raise HTTPException(400, 'Your account is not linked to a technician')
        technician = provision_technician_profile(db, u)
        if not technician:
            raise HTTPException(400, 'Your account is not linked to a technician')
        technician_id = technician.technician_id
    else:
        # For non-technician users, an explicit technician is required.
        # This remains compatible with the existing schema if an admin client
        # still sends technician_id.
        technician_id = getattr(data, 'technician_id', None)
        if not technician_id:
            raise HTTPException(
                400,
                'technician_id is required for non-technician report creation'
            )

    technician = db.query(Technician).filter_by(technician_id=technician_id).first()
    if not technician:
        raise HTTPException(404, f'Technician not found: {technician_id}')

    if not data.items:
        raise HTTPException(400, 'Daily Report must contain at least one equipment item')

    rid = next_year_report_id(db, DailyReport, DailyReport.report_id, 'DR', data.report_date.year)

    try:
        r = DailyReport(
            report_id=rid,
            report_date=data.report_date,
            technician_id=technician_id,
            plant_id=data.plant_id,
            shift=normalize_daily_shift(data.shift) or DAILY_SHIFT_DEFAULT,
            shift_engineer=data.shift_engineer,
            general_notes=data.general_notes,
            status='Draft',
        )
        db.add(r)
        db.flush()
        store_report_team(db, r, technician_id=technician_id, shift=r.shift)

        linked_wos = []
        machine_records = []

        for item in data.items:
            validate_report_item(db, item, technician_id)

            payload = item.model_dump()

            # Always calculate downtime from start/end when both are present.
            if item.downtime_start is not None and item.downtime_end is not None:
                payload['downtime_h'] = calculate_downtime(
                    item.downtime_start, item.downtime_end
                )

            row = DailyReportItem(report_id=r.id, **payload)
            db.add(row)
            db.flush()
            propose_unknown_equipment(db, r, row)

            # Automatic WO matching/creation.
            w, mode = get_or_create_wo(db, u, row, r)

            if w:
                row.wo_id = w.work_order_id
                linked_wos.append(w.work_order_id)

                # Keep WO data synchronized with the report's measured times.
                if row.maintenance_start is not None:
                    # WorkOrder stores datetime; use report date + time.
                    w.start_time = datetime.combine(
                        r.report_date, row.maintenance_start
                    )
                if row.maintenance_end is not None:
                    w.end_time = datetime.combine(
                        r.report_date, row.maintenance_end
                    )
                if row.downtime_h is not None:
                    w.downtime_h = row.downtime_h
                if row.action_taken:
                    w.work_description = row.action_taken
                    w.corrective_action = row.action_taken
                if row.spare_parts:
                    w.parts_used = row.spare_parts
                if not current_assignees(db, w):
                    w.assigned_technician_id = technician_id
                    db.add(WorkOrderAssignment(work_order_id=w.work_order_id, technician_id=technician_id))

                if w.pm_id is None and row.pm_id:
                    w.pm_id = row.pm_id

            elif mode == 'review':
                notify(
                    db,
                    None,
                    'Corrective WO Matching Review',
                    f'{rid}: multiple open corrective WOs match {row.equipment_id}; Engineer review required',
                    'wo_match',
                    rid,
                )

            # Equipment log: every maintenance activity from the daily report (inspection, routine, preventive, emergency, …).
            machine_record = upsert_machine_log_from_daily_item(db, r, row)
            if machine_record is not None:
                machine_records.append(machine_record)

            # The equipment was mentioned in the daily report, so its machine
            # record is created automatically. Equipment status is updated only
            # when actual maintenance is being performed.
            eq = db.query(Equipment).filter_by(
                equipment_id=row.equipment_id
            ).first()
            if eq:
                if row.maintenance_type in ('Corrective', 'Preventive', 'Emergency', 'Routine', 'Inspection'):
                    eq.status = 'Under Maintenance'

        # Populate report-level fields from its first item for compatibility.
        first = data.items[0]
        r.equipment_id = first.equipment_id
        r.work_summary = first.action_taken
        r.finding = first.failure_reason
        r.action_taken = first.action_taken
        r.general_notes = data.general_notes
        r.labor_hours = None
        if not r.plant_id and first.plant_id:
            r.plant_id = first.plant_id
        store_report_team(db, r, technician_id=technician_id, shift=r.shift)
        sync_machine_log_from_daily_report(db, r, db.query(DailyReportItem).filter_by(report_id=r.id).all())

        apply_spare_stock(db, '', spare_text_from_items(db.query(DailyReportItem).filter_by(report_id=r.id).all()))

        audit(
            db,
            u,
            'CREATE',
            'DailyReport',
            rid,
            new={
                'date': str(data.report_date),
                'technician_id': technician_id,
                'items': len(data.items),
                'work_orders': linked_wos,
            },
        )

        db.commit()
        db.refresh(r)

        return get_report(rid, db, u)
    except HTTPException:
        db.rollback()
        raise
    except Exception as exc:
        db.rollback()
        report_save_failed(exc)


@app.put('/daily-reports/{report_id}')
def update_report(
    report_id: str,
    data: DailyReportUpdate,
    db: Session = Depends(get_db),
    u=Depends(auth),
):
    r = db.query(DailyReport).filter_by(report_id=report_id).first()
    if not r:
        raise HTTPException(404, 'Daily Report not found')

    if r.locked_at:
        raise HTTPException(409, 'Approved report is locked')

    if r.status not in ('Draft', 'Returned'):
        raise HTTPException(
            409,
            f'Report cannot be edited while status is {r.status}'
        )

    if is_technician_account(u) and r.technician_id != u.technician_id:
        raise HTTPException(403, 'You can only edit your own reports')

    old = {
        'report_date': r.report_date,
        'shift': r.shift,
        'shift_engineer': r.shift_engineer,
    }

    try:
        header_locked = is_technician_account(u) and r.status == 'Returned'
        if not header_locked:
            if data.report_date is not None:
                r.report_date = data.report_date
            if data.shift is not None:
                r.shift = normalize_daily_shift(data.shift)
            if data.shift_engineer is not None:
                r.shift_engineer = data.shift_engineer
            if data.general_notes is not None:
                r.general_notes = data.general_notes
            if data.plant_id is not None:
                r.plant_id = data.plant_id

        current_team_ids, current_team_names, _scheduled_shift = store_report_team(db, r, technician_id=r.technician_id, shift=r.shift)
        for machine_record in db.query(MachineRecord).filter_by(daily_report_id=r.id).all():
            machine_record.team_technician_ids = ','.join(current_team_ids) or None
            machine_record.team_technicians = ', '.join(current_team_names) or None

        if data.items is not None:
            if not data.items:
                raise HTTPException(400, 'Daily Report must contain at least one item')

            # For the first implementation, rebuild item rows while the report is
            # still Draft/Returned. This keeps the API deterministic and avoids
            # duplicate Machine Records/WO links.
            assigned_rows = {}
            kept_parts = None
            existing_items = db.query(DailyReportItem).filter_by(report_id=r.id).all()
            previous_parts = spare_text_from_items(existing_items)
            previous_order_ids = {row.wo_id for row in existing_items if row.wo_id}
            equipment_by_order = {row.wo_id: row.equipment_id for row in existing_items if row.wo_id}
            if header_locked:
                sample = next((row for row in existing_items if row.spare_parts), None)
                kept_parts = sample.spare_parts if sample else None
            if is_technician_account(u):
                for existing in existing_items:
                    if existing.wo_id:
                        assigned_rows[existing.wo_id] = {
                            column.name: getattr(existing, column.name)
                            for column in existing.__table__.columns
                            if column.name != 'id'
                        }
            for existing in existing_items:
                db.expunge(existing)
            db.query(DailyReportItem).filter(
                DailyReportItem.report_id == r.id
            ).delete(synchronize_session=False)
            db.flush()

            saved_rows = []
            for item in data.items:
                validate_report_item(db, item, r.technician_id)
                payload = item.model_dump()
                if item.downtime_start is not None and item.downtime_end is not None:
                    payload['downtime_h'] = calculate_downtime(
                        item.downtime_start, item.downtime_end
                    )
                locked = assigned_rows.get(payload.get('wo_id'))
                if locked:
                    chosen = {
                        'action_taken': payload.get('action_taken'),
                        'maintenance_type': payload.get('maintenance_type') or locked.get('maintenance_type'),
                        'maintenance_start': payload.get('maintenance_start'),
                        'maintenance_end': payload.get('maintenance_end'),
                        'downtime_start': payload.get('downtime_start'),
                        'downtime_end': payload.get('downtime_end'),
                        'downtime_h': payload.get('downtime_h'),
                        'spare_parts': payload.get('spare_parts'),
                    }
                    payload = dict(locked)
                    payload.update(chosen)
                if header_locked:
                    payload['spare_parts'] = kept_parts
                if payload.get('maintenance_type') not in REPORT_ORDER_TYPES:
                    payload['wo_id'] = None
                payload.pop('report_id', None)
                row = DailyReportItem(report_id=r.id, **payload)
                db.add(row)
                db.flush()
                saved_rows.append(row)
                propose_unknown_equipment(db, r, row)
                if not row.wo_id and row.maintenance_type in ('Corrective', 'Emergency'):
                    created, _mode = get_or_create_wo(db, u, row, r)
                    if created:
                        row.wo_id = created.work_order_id
                if row.wo_id:
                    order = db.query(WorkOrder).filter_by(work_order_id=row.wo_id).first()
                    if order:
                        if row.action_taken:
                            order.corrective_action = row.action_taken
                        if row.maintenance_start is not None:
                            order.start_time = datetime.combine(r.report_date, row.maintenance_start)
                        if row.maintenance_end is not None:
                            order.end_time = datetime.combine(r.report_date, row.maintenance_end)
                        if row.downtime_h is not None:
                            order.downtime_h = row.downtime_h
                        if order.created_by == 'SYSTEM' and order.work_order_type != row.maintenance_type:
                            order.work_order_type = row.maintenance_type

            kept_ids = {row.wo_id for row in saved_rows if row.wo_id}
            for order_id in previous_order_ids - kept_ids:
                successor = next((
                    row for row in saved_rows
                    if not row.wo_id and row.equipment_id == equipment_by_order.get(order_id)
                ), None)
                retire_activity_work_order(
                    db, u, r, order_id,
                    successor.maintenance_type if successor else None,
                )

            sync_machine_log_from_daily_report(db, r, saved_rows)

            first = data.items[0]
            if not r.plant_id and saved_rows:
                item_plants = {item.plant_id for item in saved_rows if item.plant_id}
                if len(item_plants) == 1:
                    r.plant_id = next(iter(item_plants))
            store_report_team(db, r, technician_id=r.technician_id, shift=r.shift)
            sync_machine_log_from_daily_report(db, r, saved_rows)
            r.equipment_id = first.equipment_id
            r.work_summary = first.action_taken
            r.finding = first.failure_reason
            r.action_taken = first.action_taken
            apply_spare_stock(db, previous_parts, spare_text_from_items(saved_rows))

        audit(
            db,
            u,
            'UPDATE',
            'DailyReport',
            report_id,
            old=old,
            new=data.model_dump(exclude_unset=True),
        )
        db.commit()
        db.refresh(r)
        return get_report(report_id, db, u)
    except HTTPException:
        db.rollback()
        raise
    except Exception as exc:
        db.rollback()
        report_save_failed(exc)


@app.post('/daily-reports/{report_id}/submit')
def submit_report(
    report_id: str,
    db: Session = Depends(get_db),
    u=Depends(auth),
):
    r = db.query(DailyReport).filter_by(report_id=report_id).first()
    if not r:
        raise HTTPException(404, 'Daily Report not found')

    if is_technician_account(u) and r.technician_id != u.technician_id:
        raise HTTPException(403, 'You can only submit your own report')

    if r.locked_at:
        raise HTTPException(409, 'Report is locked')

    if r.status not in ('Draft', 'Returned'):
        raise HTTPException(
            409,
            f'Report cannot be submitted from status {r.status}'
        )

    items = db.query(DailyReportItem).filter_by(report_id=r.id).all()
    if not items:
        raise HTTPException(400, 'Cannot submit an empty Daily Report')

    # Registered equipment must exist. Manual entries are valid because a
    # technician is allowed to report equipment not registered in the CMMS.
    for item in items:
        if item.wo_id and (not item.action_taken or item.maintenance_start is None or item.maintenance_end is None):
            raise HTTPException(400, 'Enter the repair actions and the repair start and end time for each accepted work order')
        if item.is_manual_entry:
            continue
        if not db.query(Equipment).filter_by(
            equipment_id=item.equipment_id
        ).first():
            raise HTTPException(
                400,
                f'Equipment not found: {item.equipment_id}'
            )

    r.status = 'Submitted'
    r.submitted_at = datetime.utcnow()
    r.return_reason = None
    r.returned_at = None

    for eng in db.query(User).filter(
        User.role.in_(list(ENGINEER)),
        User.is_active == True,
    ).all():
        notify(
            db,
            eng.id,
            'Daily Report Submitted',
            f'{r.report_id} requires engineer review',
            'daily_report',
            r.report_id,
        )
    schedule_engineer_push(
        db,
        kind='daily_report',
        ref=r.report_id,
        title='تقرير يومي جديد',
        body=f'{r.report_id} وصل ويحتاج مراجعة المهندس.',
        url='/index.html#daily-reports',
    )

    audit(db, u, 'SUBMIT', 'DailyReport', report_id)
    db.commit()
    db.refresh(r)
    return r


def complete_work_orders_on_report(db, report, user, now):
    """An approved daily report completes every work order written on it."""
    items = db.query(DailyReportItem).filter(
        DailyReportItem.report_id == report.id,
        DailyReportItem.wo_id.isnot(None),
    ).all()
    completed = []
    seen = set()
    for item in items:
        if not item.wo_id or item.wo_id in seen:
            continue
        seen.add(item.wo_id)
        order = db.query(WorkOrder).filter_by(work_order_id=item.wo_id).first()
        if not order or order.status in ('Completed', 'Cancelled'):
            continue
        previous = order.status
        order.status = 'Completed'
        if not order.closed_by:
            order.closed_by = user.username if user else 'SYSTEM'
        if not order.closing_date:
            order.closing_date = plant_now()
        audit(
            db, user, 'COMPLETE', 'WorkOrder', order.work_order_id,
            old={'status': previous},
            new={'status': 'Completed', 'report_id': report.report_id},
        )
        completed.append(order.work_order_id)
    return completed


@app.post('/daily-reports/{report_id}/approve')
def approve_report(
    report_id: str,
    db: Session = Depends(get_db),
    u=Depends(role(*ENGINEER)),
):
    r = db.query(DailyReport).filter_by(report_id=report_id).first()
    if not r:
        raise HTTPException(404, 'Daily Report not found')

    if r.locked_at:
        raise HTTPException(409, 'Approved report is already locked')

    if r.status != 'Submitted':
        raise HTTPException(
            409,
            f'Only Submitted reports can be approved; current status: {r.status}'
        )

    now = datetime.utcnow()
    r.status = 'Approved'
    r.approved_at = now
    r.approved_by = u.full_name
    r.locked_at = now
    report_items = db.query(DailyReportItem).filter_by(report_id=r.id).all()
    sync_machine_log_from_daily_report(db, r, report_items)
    completed_orders = complete_work_orders_on_report(db, r, u, now)

    audit(
        db,
        u,
        'APPROVE',
        'DailyReport',
        report_id,
        new={
            'approved_by': u.full_name,
            'approved_at': str(now),
            'print_ready': True,
        },
    )

    # Notify the report technician.
    if r.technician_id:
        tech_user = db.query(User).filter(
            User.technician_id == r.technician_id,
            User.is_active == True,
        ).first()
        if tech_user:
            notify(
                db,
                tech_user.id,
                'Daily Report Approved',
                f'{r.report_id} was approved by {u.full_name}',
                'daily_report_approved',
                r.report_id,
            )

    db.commit()
    db.refresh(r)

    return {
        'report_id': r.report_id,
        'status': r.status,
        'approved_by': r.approved_by,
        'approved_at': r.approved_at,
        'locked_at': r.locked_at,
        'print_ready': True,
        'completed_work_orders': completed_orders,
    }


@app.post('/daily-reports/{report_id}/return')
def return_report(
    report_id: str,
    reason: str = '',
    db: Session = Depends(get_db),
    u=Depends(role(*ENGINEER)),
):
    r = db.query(DailyReport).filter_by(report_id=report_id).first()
    if not r:
        raise HTTPException(404, 'Daily Report not found')

    if r.locked_at:
        raise HTTPException(409, 'Approved report cannot be returned')

    if r.status != 'Submitted':
        raise HTTPException(
            409,
            f'Only Submitted reports can be returned; current status: {r.status}'
        )

    reason = (reason or '').strip()
    if not reason:
        raise HTTPException(400, 'Enter the reason for rejecting this report.')

    r.status = 'Returned'
    r.return_reason = reason
    r.returned_at = datetime.utcnow()

    audit(
        db,
        u,
        'RETURN',
        'DailyReport',
        report_id,
        new={'reason': reason},
    )

    if r.technician_id:
        tech_user = db.query(User).filter(
            User.technician_id == r.technician_id,
            User.is_active == True,
        ).first()
        if tech_user:
            notify(
                db,
                tech_user.id,
                'Daily Report Returned',
                f'{r.report_id} was returned by {u.full_name}. Reason: {reason}',
                'daily_report_returned',
                r.report_id,
            )

    db.commit()
    db.refresh(r)
    return r

def remove_work_order(db, order):
    order_id = order.work_order_id
    db.query(WorkOrderAssignment).filter_by(work_order_id=order_id).delete(synchronize_session=False)
    db.expire(order, ['assignments'])
    db.query(Measurement).filter_by(work_order_id=order_id).delete(synchronize_session=False)
    db.query(PartUsed).filter_by(work_order_id=order_id).delete(synchronize_session=False)
    db.query(AnnualPMDayTask).filter_by(work_order_id=order_id).update(
        {AnnualPMDayTask.work_order_id: None}, synchronize_session=False,
    )
    db.query(LubricationLine).filter_by(work_order_id=order_id).update(
        {LubricationLine.work_order_id: None}, synchronize_session=False,
    )
    db.query(DailyReport).filter(DailyReport.work_order_id == order_id).update(
        {DailyReport.work_order_id: None}, synchronize_session=False,
    )
    db.query(DailyReportItem).filter(DailyReportItem.wo_id == order_id).update(
        {DailyReportItem.wo_id: None}, synchronize_session=False,
    )
    db.query(MachineRecord).filter_by(wo_id=order_id).delete(synchronize_session=False)
    db.query(Notification).filter(Notification.related_id == order_id).delete(synchronize_session=False)
    db.delete(order)


def purge_kpi_history(db, equipment_ids=None, plant_id=None, line_ids=None):
    """Remove the records that still draw a deleted plant or machine on the KPI charts."""
    equipment_ids = [value for value in (equipment_ids or []) if value]
    line_ids = [value for value in (line_ids or []) if value]
    order_filters = []
    if equipment_ids:
        order_filters.append(WorkOrder.equipment_id.in_(equipment_ids))
        order_filters.append(WorkOrder.manual_equipment_code.in_(equipment_ids))
    if plant_id:
        order_filters.append(WorkOrder.manual_plant_id == plant_id)
    if line_ids:
        order_filters.append(WorkOrder.manual_line_id.in_(line_ids))
    if order_filters:
        for order in db.query(WorkOrder).filter(or_(*order_filters)).all():
            remove_work_order(db, order)
    if equipment_ids:
        db.query(MachineRecord).filter(MachineRecord.equipment_id.in_(equipment_ids)).delete(synchronize_session=False)
    if plant_id:
        reports = db.query(DailyReport).filter(DailyReport.plant_id == plant_id).all()
        report_ids = [row.id for row in reports]
        if report_ids:
            db.query(DailyReportItem).filter(DailyReportItem.report_id.in_(report_ids)).delete(synchronize_session=False)
            db.query(MachineRecord).filter(MachineRecord.daily_report_id.in_(report_ids)).delete(synchronize_session=False)
            for row in reports:
                db.delete(row)
    item_filters = []
    if equipment_ids:
        item_filters.append(DailyReportItem.equipment_id.in_(equipment_ids))
        item_filters.append(DailyReportItem.equipment_code.in_(equipment_ids))
    if plant_id:
        item_filters.append(DailyReportItem.plant_id == plant_id)
    if line_ids:
        item_filters.append(DailyReportItem.line_id.in_(line_ids))
    if item_filters:
        db.query(DailyReportItem).filter(or_(*item_filters)).delete(synchronize_session=False)
    plan_filters = []
    if equipment_ids:
        plan_filters.append(PMPlan.equipment_id.in_(equipment_ids))
        plan_filters.append(PMPlan.manual_equipment_code.in_(equipment_ids))
    if plant_id:
        plan_filters.append(PMPlan.manual_plant_id == plant_id)
    if line_ids:
        plan_filters.append(PMPlan.manual_line_id.in_(line_ids))
    if plan_filters:
        db.query(PMPlan).filter(or_(*plan_filters)).delete(synchronize_session=False)
    if equipment_ids:
        db.query(Component).filter(Component.equipment_id.in_(equipment_ids)).delete(synchronize_session=False)
        db.query(SOP).filter(SOP.equipment_id.in_(equipment_ids)).delete(synchronize_session=False)
        db.query(SOPParagraph).filter(SOPParagraph.equipment_id.in_(equipment_ids)).delete(synchronize_session=False)
        db.query(SOPManual).filter(SOPManual.equipment_id.in_(equipment_ids)).delete(synchronize_session=False)
        db.query(Measurement).filter(Measurement.equipment_id.in_(equipment_ids)).delete(synchronize_session=False)
        db.query(PartUsed).filter(PartUsed.equipment_id.in_(equipment_ids)).delete(synchronize_session=False)
        db.query(SparePartEquipment).filter(SparePartEquipment.equipment_id.in_(equipment_ids)).delete(synchronize_session=False)
        db.query(MotorConditionReading).filter(or_(
            MotorConditionReading.equipment_id.in_(equipment_ids),
            MotorConditionReading.machine.in_(equipment_ids),
        )).delete(synchronize_session=False)
        db.query(DailyReport).filter(DailyReport.equipment_id.in_(equipment_ids)).update(
            {DailyReport.equipment_id: None}, synchronize_session=False,
        )
    target_filters = []
    if equipment_ids:
        target_filters.append(KpiTarget.equipment_id.in_(equipment_ids))
    if plant_id:
        target_filters.append(KpiTarget.plant_id == plant_id)
    if line_ids:
        target_filters.append(KpiTarget.line_id.in_(line_ids))
    if target_filters:
        db.query(KpiTarget).filter(or_(*target_filters)).delete(synchronize_session=False)


@app.delete('/plants/{plant_id}')
def delete_plant(plant_id: str, db: Session = Depends(get_db), u=Depends(role(*ENGINEER))):
    plant = db.query(Plant).filter_by(plant_id=plant_id).first()
    if not plant:
        raise HTTPException(404, 'Plant not found')
    plans = db.query(AnnualPMPlan).filter_by(plant_id=plant_id).all()
    plan_ids = [plan.id for plan in plans]
    if plan_ids:
        task_ids = [row.id for row in db.query(AnnualPMDayTask.id).filter(AnnualPMDayTask.plan_id.in_(plan_ids)).all()]
        if task_ids:
            dispatch_ids = [row.id for row in db.query(PreventiveDispatch.id).filter(PreventiveDispatch.annual_task_id.in_(task_ids)).all()]
            if dispatch_ids:
                db.query(PreventiveDispatchAssignment).filter(PreventiveDispatchAssignment.dispatch_id.in_(dispatch_ids)).delete(synchronize_session=False)
                db.query(PreventiveDispatch).filter(PreventiveDispatch.id.in_(dispatch_ids)).delete(synchronize_session=False)
            db.query(AnnualPMDayTask).filter(AnnualPMDayTask.id.in_(task_ids)).delete(synchronize_session=False)
        db.query(AnnualPMItem).filter(AnnualPMItem.plan_id.in_(plan_ids)).delete(synchronize_session=False)
        db.query(AnnualPMPlan).filter(AnnualPMPlan.id.in_(plan_ids)).delete(synchronize_session=False)
    line_ids = [row.line_id for row in db.query(PlantLine).filter_by(plant_id=plant_id).all()]
    if line_ids:
        db.query(LineSection).filter(LineSection.line_id.in_(line_ids)).delete(synchronize_session=False)
    equipment_ids = [
        row.equipment_id for row in db.query(Equipment).filter(Equipment.plant_id == plant_id).all()
    ]
    purge_kpi_history(db, equipment_ids, plant_id, line_ids)
    db.flush()
    if equipment_ids:
        db.query(Equipment).filter(Equipment.equipment_id.in_(equipment_ids)).delete(synchronize_session=False)
    # Remove plant-scoped settings and technician access before deleting the plant;
    # these tables carry foreign keys to plants and otherwise reject the delete.
    db.query(WorkShiftTime).filter_by(plant_id=plant_id).delete(synchronize_session=False)
    db.query(TechnicianPlant).filter_by(plant_id=plant_id).delete(synchronize_session=False)
    db.query(WorkSchedule).filter_by(plant_id=plant_id).delete(synchronize_session=False)
    db.query(PlantLine).filter_by(plant_id=plant_id).delete(synchronize_session=False)
    db.delete(plant)
    audit(db, u, 'DELETE', 'Plant', plant_id)
    db.commit()
    return {'ok': True, 'deleted': plant_id}


@app.delete('/lines/{line_id}')
def delete_line(line_id: str, db: Session = Depends(get_db), u=Depends(role(*ENGINEER))):
    line = db.query(PlantLine).filter_by(line_id=line_id).first()
    if not line:
        raise HTTPException(404, 'Line not found')
    db.query(Equipment).filter(Equipment.line_id == line_id).update(
        {Equipment.line_id: None, Equipment.section_id: None}, synchronize_session=False,
    )
    db.query(LineSection).filter(LineSection.line_id == line_id).delete(synchronize_session=False)
    db.query(KpiTarget).filter(KpiTarget.line_id == line_id).delete(synchronize_session=False)
    db.delete(line)
    audit(db, u, 'DELETE', 'PlantLine', line_id)
    db.commit()
    return {'ok': True}


@app.delete('/equipment/{equipment_id}')
def delete_equipment(equipment_id: str, db: Session = Depends(get_db), u=Depends(role(*ENGINEER)), plant_id: str | None = None, line_id: str | None = None):
    equipment = find_equipment(db, equipment_id, plant_id, line_id)
    if not equipment:
        raise HTTPException(404, 'Equipment not found')
    purge_kpi_history(db, [equipment.equipment_id])
    db.flush()
    db.query(SparePartEquipment).filter_by(equipment_id=equipment.equipment_id).delete(synchronize_session=False)
    db.delete(equipment)
    audit(db, u, 'DELETE', 'Equipment', equipment_id)
    db.commit()
    return {'ok': True}


@app.delete('/daily-reports/{report_id}')
def delete_daily_report(report_id: str, db: Session = Depends(get_db), u=Depends(role(*ENGINEER))):
    report = db.query(DailyReport).filter_by(report_id=report_id).first()
    if not report:
        raise HTTPException(404, 'Daily report not found')
    previous_parts = spare_text_from_items(db.query(DailyReportItem).filter_by(report_id=report.id).all())
    apply_spare_stock(db, previous_parts, '')
    db.query(DailyReportItem).filter_by(report_id=report.id).delete(synchronize_session=False)
    db.query(DailyReportPhoto).filter_by(report_id=report.id).delete(synchronize_session=False)
    db.query(MachineRecord).filter_by(daily_report_id=report.id).delete(synchronize_session=False)
    db.delete(report)
    audit(db, u, 'DELETE', 'DailyReport', report_id)
    db.commit()
    return {'ok': True}


@app.delete('/lubrication-reports/{report_id}')
def delete_lubrication_report(report_id: str, db: Session = Depends(get_db), u=Depends(role(*ENGINEER))):
    report = db.query(LubricationReport).filter_by(report_id=report_id).first()
    if not report:
        raise HTTPException(404, 'Lubrication report not found')
    db.query(LubricationLine).filter_by(report_id=report.id).delete(synchronize_session=False)
    db.delete(report)
    audit(db, u, 'DELETE', 'LubricationReport', report_id)
    db.commit()
    return {'ok': True}


@app.delete('/work-orders/{work_order_id}')
def delete_work_order(work_order_id: str, db: Session = Depends(get_db), u=Depends(role(*ENGINEER))):
    order = db.query(WorkOrder).filter_by(work_order_id=work_order_id).first()
    if not order:
        raise HTTPException(404, 'Work order not found')
    remove_work_order(db, order)
    audit(db, u, 'DELETE', 'WorkOrder', work_order_id)
    db.commit()
    return {'ok': True}


@app.delete('/machine-records/{record_id}')
def delete_machine_record(record_id: int, db: Session = Depends(get_db), u=Depends(role(*ENGINEER))):
    record = db.get(MachineRecord, record_id)
    if not record:
        raise HTTPException(404, 'Machine record not found')
    db.delete(record)
    audit(db, u, 'DELETE', 'MachineRecord', record_id)
    db.commit()
    return {'ok': True}


@app.get('/machine-records')
def machine_records(equipment_id:str|None=None,db:Session=Depends(get_db),u=Depends(auth)):
    q=db.query(MachineRecord)
    if equipment_id:q=q.filter(MachineRecord.equipment_id==equipment_id)
    if is_technician_account(u):
        if not u.technician_id:
            return []
        wo_ids = [row.work_order_id for row in visible_to_technician(db.query(WorkOrder), u.technician_id).all()]
        clauses = [MachineRecord.technician_id == u.technician_id]
        if wo_ids:
            clauses.append(MachineRecord.wo_id.in_(wo_ids))
        q = q.filter(or_(*clauses))
    records = q.order_by(MachineRecord.record_date.desc(),MachineRecord.id.desc()).all()
    report_ids = {row.daily_report_id for row in records if row.daily_report_id}
    item_ids = {row.daily_report_item_id for row in records if row.daily_report_item_id}
    order_ids = {row.wo_id for row in records if row.wo_id}
    reports = {row.id: row for row in db.query(DailyReport).filter(DailyReport.id.in_(report_ids)).all()} if report_ids else {}
    report_items = {row.id: row for row in db.query(DailyReportItem).filter(DailyReportItem.id.in_(item_ids)).all()} if item_ids else {}
    work_orders = {row.work_order_id: row for row in db.query(WorkOrder).filter(WorkOrder.work_order_id.in_(order_ids)).all()} if order_ids else {}

    result = []
    for record in records:
        payload = as_dict(record)
        # Equipment numbers can repeat between plants and lines. Attach the
        # source location so the UI can display each line in the right log.
        item = report_items.get(record.daily_report_item_id)
        report = reports.get(record.daily_report_id)
        order = work_orders.get(record.wo_id)
        if item:
            plant_id = item.plant_id or (report.plant_id if report else None)
            payload['plant_id'] = plant_id
            payload['line_id'] = item.line_id
            equipment_matches = db.query(Equipment).filter_by(equipment_id=record.equipment_id).all()
            plant_matches = [row for row in equipment_matches if not plant_id or row.plant_id == plant_id]
            if item.line_id and any(row.line_id == item.line_id for row in plant_matches):
                payload['line_id'] = item.line_id
            else:
                entered_line_number = str(item.entered_line_number or '').strip()
                line = db.query(PlantLine).filter(
                    PlantLine.plant_id == plant_id,
                    func.lower(PlantLine.line_number) == entered_line_number.lower(),
                ).first() if plant_id and entered_line_number else None
                line_match = next((row for row in plant_matches if line and row.line_id == line.line_id), None)
                if line_match:
                    payload['line_id'] = line_match.line_id
                elif len(plant_matches) == 1:
                    payload['line_id'] = plant_matches[0].line_id
        elif report:
            payload['plant_id'] = report.plant_id
            linked_items = db.query(DailyReportItem).filter_by(
                report_id=report.id, equipment_id=record.equipment_id,
            ).all()
            matching_item = next((row for row in linked_items if row.plant_id == report.plant_id), None)
            payload['line_id'] = matching_item.line_id if matching_item else None
        elif order:
            payload['plant_id'] = order.manual_plant_id
            payload['line_id'] = order.manual_line_id
            if order.equipment_id:
                equipment = db.query(Equipment).filter_by(equipment_id=order.equipment_id).all()
                matching_equipment = next((row for row in equipment if
                    (not order.manual_plant_id or row.plant_id == order.manual_plant_id)
                    and (not order.manual_line_id or row.line_id == order.manual_line_id)), None)
                if matching_equipment:
                    payload['plant_id'] = matching_equipment.plant_id
                    payload['line_id'] = matching_equipment.line_id
        result.append(payload)
    return result


@app.post('/machine-records/reconcile-approved-daily-reports')
def reconcile_approved_daily_report_machine_records(
    report_id: str | None = None,
    db: Session = Depends(get_db),
    u=Depends(role(*ENGINEER)),
):
    """Repair approved report activities that are missing from equipment logs."""
    result = backfill_approved_daily_report_machine_logs(db, report_id=report_id)
    audit(
        db, u, 'RECONCILE', 'MachineRecord', report_id or 'approved-daily-reports',
        new=result,
    )
    db.commit()
    return result


FORM_NUMBERS = {
    'daily': 'DR',
    'job_order': 'PMF 17-04',
    'lubrication': 'PMF 17-05 rev.a',
    'motor': 'PMF 25-6',
    'equipment_log': '',
    'annual_plan': '',
}

def form_number_map(db: Session) -> dict[str, str]:
    stored = {row.form_key: (row.form_no or '').strip() for row in db.query(FormNumber).all()}
    return {key: (stored.get(key) or default) for key, default in FORM_NUMBERS.items()}

@app.get('/form-numbers')
def read_form_numbers(db: Session = Depends(get_db), u=Depends(auth)):
    return form_number_map(db)

@app.put('/form-numbers')
def save_form_numbers(data: FormNumbersUpdate, db: Session = Depends(get_db), u=Depends(role(*ENGINEER))):
    unknown = [key for key in data.forms if key not in FORM_NUMBERS]
    if unknown:
        raise HTTPException(400, 'Unknown document')
    saved = {}
    for key, value in data.forms.items():
        text_value = (value or '').strip()
        if len(text_value) > 80 or any(ord(ch) < 32 for ch in text_value):
            raise HTTPException(400, 'Form number is too long')
        row = db.get(FormNumber, key)
        if row is None:
            db.add(FormNumber(form_key=key, form_no=text_value))
        else:
            row.form_no = text_value
        saved[key] = text_value
    audit(db, u, 'UPDATE', 'FormNumber', 'forms', new=saved)
    db.commit()
    return form_number_map(db)

@app.get('/iso-records')
def iso_records(db:Session=Depends(get_db),u=Depends(auth)): return db.query(ISORecord).order_by(ISORecord.document_number).all()
@app.post('/iso-records')
def create_iso(data:ISOCreate,db:Session=Depends(get_db),u=Depends(role(*ENGINEER))):
    o=ISORecord(**data.model_dump()); db.add(o); audit(db,u,'CREATE','ISORecord',data.document_number,new=data.model_dump()); db.commit(); db.refresh(o); return o
@app.get('/notifications')
def notifications(db: Session = Depends(get_db), u=Depends(auth)):
    today = plant_today()
    if u.role in ENGINEER and today.weekday() == 3:
        next_saturday = today + timedelta(days=(5 - today.weekday()) % 7)
        schedule_week = next_saturday.isoformat()
        already_sent = db.query(Notification).filter_by(
            kind='work_schedule_reminder', related_id=schedule_week,
        ).first()
        if not already_sent:
            engineers = db.query(User).filter(
                User.role.in_(ENGINEER), User.is_active == True,
            ).all()
            for engineer in engineers:
                notify(
                    db, engineer.id, 'Work schedule reminder',
                    'Please set the technician shifts for the week starting Saturday.',
                    kind='work_schedule_reminder', related_id=schedule_week,
                )
            if engineers:
                schedule_engineer_push(
                    db,
                    kind='work_schedule_reminder',
                    ref=schedule_week,
                    title='Work schedule reminder',
                    body='Please set the technician shifts for the week starting Saturday.',
                    url='/index.html?page=work-schedule',
                )
                db.commit()
    return db.query(Notification).filter(
        or_(Notification.user_id == u.id, Notification.user_id == None),
    ).order_by(Notification.created_at.desc()).limit(100).all()
@app.post('/notifications/{nid}/read')
def notification_read(nid:int,db:Session=Depends(get_db),u=Depends(auth)):
    n=db.get(Notification,nid)
    if n and (n.user_id is None or n.user_id==u.id): n.is_read=True; db.commit()
    return {'ok':True}

@app.get('/push/key')
def push_key(db:Session=Depends(get_db), u=Depends(auth)):
    try:
        return {'public_key': push_public_key(db)}
    except Exception as exc:
        detail = str(exc).strip() or exc.__class__.__name__
        raise HTTPException(500, f'Push key failed: {detail[:280]}') from exc

@app.get('/push/status')
def push_status(db: Session = Depends(get_db), u=Depends(auth)):
    if u.role not in TECHNICIAN and u.role != 'MAINTENANCE_ENGINEER':
        return {'allowed': False, 'registered': 0}
    try:
        return {
            'allowed': True,
            'registered': subscription_count(db, u.id),
        }
    except Exception:
        return {'allowed': True, 'registered': 0}

@app.post('/push/subscribe')
def push_subscribe(data:PushSubscribe, db:Session=Depends(get_db), u=Depends(auth)):
    if u.role not in TECHNICIAN and u.role != 'MAINTENANCE_ENGINEER':
        raise HTTPException(403, 'Only a technician or maintenance engineer can receive phone notices.')
    try:
        if not save_subscription(db, u, data.endpoint, data.p256dh, data.auth):
            raise HTTPException(400, 'The phone could not be registered for notices.')
        return {'ok': True, 'registered': subscription_count(db, u.id)}
    except HTTPException:
        raise
    except Exception as exc:
        db.rollback()
        detail = str(exc).strip() or exc.__class__.__name__
        raise HTTPException(500, f'Push subscribe failed: {detail[:280]}') from exc

@app.post('/push/test')
def push_test(db: Session = Depends(get_db), u=Depends(auth)):
    if u.role not in TECHNICIAN and u.role != 'MAINTENANCE_ENGINEER':
        raise HTTPException(403, 'Only a technician or maintenance engineer can receive phone notices.')
    try:
        if subscription_count(db, u.id) < 1:
            raise HTTPException(400, 'Enable phone notices on this device first.')
        if not send_test_push(db, u.id):
            raise HTTPException(400, 'The phone could not receive the test notice. Enable phone notices again.')
        return {'ok': True}
    except HTTPException:
        raise
    except Exception as exc:
        db.rollback()
        detail = str(exc).strip() or exc.__class__.__name__
        raise HTTPException(500, f'Push test failed: {detail[:280]}') from exc
@app.get('/audit')
def audit_log(db:Session=Depends(get_db),u=Depends(role(*DEVELOPER))): return db.query(AuditTrail).order_by(AuditTrail.created_at.desc()).limit(500).all()

@app.post('/automation/pm/run')
def run_pm_automation(db:Session=Depends(get_db),u=Depends(role(*ENGINEER))):
    target=date.today()+timedelta(days=1); created=[]
    for p in db.query(PMPlan).filter(PMPlan.active==True,PMPlan.next_due_date==target).all():
        existing=db.query(WorkOrder).filter(WorkOrder.pm_id==p.pm_id,WorkOrder.status.notin_(['Closed','Cancelled'])).first()
        if existing: continue
        equipment = db.query(Equipment).filter_by(equipment_id=p.equipment_id).first()
        wid = draft_work_order_id()
        w=WorkOrder(work_order_id=wid,work_order_number=None,records_committed=False,work_order_type='Preventive',equipment_id=p.equipment_id,component_id=p.component_id,pm_id=p.pm_id,priority=p.priority,status='Open',problem_description='Scheduled PM',work_description=p.task,planned_date=p.next_due_date,created_by='SYSTEM')
        db.add(w); db.flush(); created.append(wid)
        added = apply_assignment(db, None, w, active_technician_ids(db), had_assignees=False)
        queue_work_order_pushes(added, w)
    db.commit(); return {'created':created,'due_date':str(target)}

LUBE_SHIFTS = {
    'Morning (07:00 - 15:00)',
    'Evening (15:00 - 23:00)',
    'Night (23:00 - 07:00)',
}
DAILY_SHIFT_DEFAULT = 'Morning (07:00 - 15:00)'
DAILY_SHIFTS = {
    'Morning (07:00 - 15:00)',
    'Evening (15:00 - 23:00)',
    'Night (23:00 - 07:00)',
    'Morning 12h (07:00 - 19:00)',
    'Night 12h (19:00 - 07:00)',
}
# Older 12h labels from the previous two-shift rollout.
DAILY_SHIFTS_LEGACY = {
    'Morning (07:00 - 19:00)',
    'Night (19:00 - 07:00)',
}
LUBE_DAYS = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday']
LUBE_WORK_TYPES = {'Oil change', 'Grease change', 'Other'}


def normalize_daily_shift(value: str | None) -> str | None:
    text = (value or '').strip()
    if not text:
        return None
    if text in DAILY_SHIFTS or text in DAILY_SHIFTS_LEGACY:
        return text
    raise HTTPException(400, 'Choose a valid daily maintenance shift')


def shift_category(value: str | None) -> str | None:
    text_value = (value or '').strip()
    if text_value.startswith(('Morning 12h', 'Morning (07:00 - 19:00)')):
        return 'Morning12'
    if text_value.startswith(('Night 12h', 'Night (19:00 - 07:00)')):
        return 'Night12'
    if text_value.startswith('Morning'):
        return 'Morning'
    if text_value.startswith('Evening'):
        return 'Evening'
    if text_value.startswith('Night'):
        return 'Night'
    return None


def canonical_shift_label(value: str | None) -> str | None:
    return {
        'Morning': 'Morning (07:00 - 15:00)',
        'Evening': 'Evening (15:00 - 23:00)',
        'Night': 'Night (23:00 - 07:00)',
        'Morning12': 'Morning 12h (07:00 - 19:00)',
        'Night12': 'Night 12h (19:00 - 07:00)',
    }.get(shift_category(value))


def scheduled_team_details(db, technician_id, work_date, plant_id, shift=None):
    if not technician_id or not work_date or not plant_id:
        return [], [], None
    rows = db.query(WorkSchedule).filter_by(plant_id=plant_id, work_date=work_date).all()
    own = next((row for row in rows if row.technician_id == technician_id), None)
    if not own or (shift and shift_category(own.shift) != shift_category(shift)):
        return [], [], own.shift if own else None
    own_shift = shift_category(own.shift)
    team_ids = sorted({row.technician_id for row in rows if row.technician_id != technician_id and shift_category(row.shift) == own_shift})
    names = db.query(Technician).filter(Technician.technician_id.in_(team_ids)).order_by(Technician.name).all() if team_ids else []
    return team_ids, [row.name for row in names], own.shift


def store_report_team(db, report, technician_id=None, shift=None):
    ids, names, scheduled_shift = scheduled_team_details(
        db,
        technician_id or report.technician_id,
        report.report_date,
        report.plant_id,
    )
    if scheduled_shift:
        report.shift = canonical_shift_label(scheduled_shift) or report.shift
    report.team_technician_ids = ','.join(ids) if ids else None
    report.team_technicians = ', '.join(names) if names else None
    return ids, names, scheduled_shift


def work_order_team(db, work_order, technician_id, work_date=None):
    equipment = db.query(Equipment).filter_by(equipment_id=work_order.equipment_id).first() if work_order.equipment_id else None
    plant_id = equipment.plant_id if equipment else work_order.manual_plant_id
    return scheduled_team_details(db, technician_id, work_date or date.today(), plant_id)


def technician_names(db, technician_ids):
    ids = [value for value in (technician_ids or []) if value]
    rows = db.query(Technician).filter(Technician.technician_id.in_(ids)).all() if ids else []
    names_by_id = {row.technician_id: row.name for row in rows}
    return [names_by_id[value] for value in ids if value in names_by_id]


def propose_lubrication_equipment(db, report, technician_id, code, name):
    """Send an unknown machine from the oil and grease log to the maintenance engineer."""
    existing = db.query(PendingEquipment).filter(
        func.lower(PendingEquipment.equipment_code) == code.lower(),
        PendingEquipment.status == 'Pending',
    ).first()
    if existing:
        existing.equipment_name = name[:150]
        existing.report_id = report.report_id
        existing.technician_id = technician_id
        return False
    db.add(PendingEquipment(
        equipment_code=code[:50],
        equipment_name=name[:150],
        report_id=report.report_id,
        technician_id=technician_id,
        status='Pending',
    ))
    engineers = db.query(User).filter(User.role == 'MAINTENANCE_ENGINEER', User.is_active == True).all()
    if not engineers:
        engineers = db.query(User).filter(User.role.in_(list(ENGINEER)), User.is_active == True).all()
    for engineer in engineers:
        notify(
            db,
            engineer.id,
            'معدات جديدة',
            f'{code} — {name} أُضيفت من تقرير الزيوت والشحوم وتحتاج إلى موافقة.',
            'pending_equipment',
            code,
        )
    schedule_engineer_push(
        db,
        kind='pending_equipment',
        ref=code,
        title='معدة جديدة بانتظار الموافقة',
        body=f'{code} — {name} وصلت من تقرير الزيوت والشحوم وتحتاج موافقتك.',
        url='/index.html#equipment',
    )
    return True


def lube_query(db: Session, u):
    query = db.query(LubricationReport)
    if is_technician_account(u):
        profile = provision_technician_profile(db, u)
        if not profile:
            return query.filter(LubricationReport.id == -1)
        query = query.filter(LubricationReport.technician_id == profile.technician_id)
    return query


def lube_payload(db: Session, row: LubricationReport):
    technician = db.query(Technician).filter_by(technician_id=row.technician_id).first()
    lines = db.query(LubricationLine).filter_by(report_id=row.id).order_by(
        LubricationLine.sort_order, LubricationLine.id
    ).all()
    return {
        'report_id': row.report_id,
        'report_date': row.report_date.isoformat(),
        'day_name': row.day_name,
        'shift': row.shift,
        'technician_id': row.technician_id,
        'technician_name': technician.name if technician else row.technician_id,
        'status': row.status or 'Draft',
        'approved_by': row.approved_by,
        'approved_at': row.approved_at.isoformat() if row.approved_at else None,
        'lines': [
            {
                'equipment_code': line.equipment_code,
                'equipment_name': line.equipment_name,
                'plant_id': line.plant_id,
                'line_id': line.line_id,
                'component': line.component,
                'quantity': line.quantity,
                'lubricant_name': line.lubricant_name,
                'notes': line.notes,
                'work_type': line.work_type or '',
                'work_order_id': line.work_order_id,
            }
            for line in lines
        ],
    }


def settle_oil_change_pm(db: Session, order: WorkOrder, done_on: date, code: str):
    """Complete one matching preventive occurrence and move its plan forward."""
    needle = code.strip().lower()
    linked = db.query(AnnualPMDayTask).filter(AnnualPMDayTask.work_order_id == order.work_order_id).first()
    if linked is None and needle:
        candidates = db.query(AnnualPMDayTask).filter(
            func.lower(AnnualPMDayTask.machine_code) == needle,
            AnnualPMDayTask.work_date <= done_on,
        ).order_by(AnnualPMDayTask.work_date.desc(), AnnualPMDayTask.id.desc()).all()
        open_tasks = []
        for task in candidates:
            if task.work_order_id and task.work_order_id != order.work_order_id:
                continue
            open_tasks.append(task)
        same_day = [
            task for task in open_tasks
            if task.work_date == done_on and (task.maintenance_type or 'Preventive') in ('Lubrication', 'Preventive')
        ]
        linked = next((task for task in same_day if task.maintenance_type == 'Lubrication'), None)
        if linked is None and same_day:
            linked = same_day[0]
        if linked is None:
            linked = next((task for task in open_tasks if task.maintenance_type == 'Lubrication'), None)
        if linked is not None:
            linked.work_order_id = order.work_order_id
            if linked.released_at is None:
                linked.released_at = datetime.utcnow()
    if order.pm_id or not needle:
        return
    plans = db.query(PMPlan).filter(PMPlan.active == True)
    if order.equipment_id:
        plans = plans.filter(PMPlan.equipment_id == order.equipment_id)
    else:
        plans = plans.filter(func.lower(PMPlan.manual_equipment_code) == needle)
    plan = None
    for candidate in plans.order_by(PMPlan.next_due_date).all():
        if candidate.next_due_date is None or candidate.next_due_date <= done_on:
            plan = candidate
            break
    if plan is None:
        return
    plan.last_pm_date = done_on
    plan.next_due_date = done_on + timedelta(days=_plan_cycle_days(plan))
    order.pm_id = plan.pm_id


def record_oil_change(db, user, report, technician_id, equipment, code, name, component, quantity, lubricant, notes, existing_order_id, plant_id=None, line_id=None):
    """Record a finished oil change, its work order, and the machine history."""
    details = ' — '.join(part for part in (lubricant, quantity, component, notes) if part)
    text = f'Oil change: {details}' if details else 'Oil change'
    order = db.query(WorkOrder).filter_by(work_order_id=existing_order_id).first() if existing_order_id else None
    if order is None:
        plant_id = (equipment.plant_id if equipment and equipment.plant_id else None) or plant_id or getattr(report, 'plant_id', None)
        line_id = (equipment.line_id if equipment and equipment.line_id else None) or line_id
        work_order_id = next_work_order_id(db, plant_id, report.report_date.year)
        done_at = datetime.combine(report.report_date, datetime.min.time())
        order = WorkOrder(
            work_order_id=work_order_id,
            work_order_number=work_order_id,
            work_order_type='Lubrication',
            equipment_id=equipment.equipment_id if equipment else None,
            manual_equipment_code=None if equipment else code,
            manual_equipment_name=None if equipment else name,
            manual_plant_id=None if equipment else plant_id,
            manual_line_id=None if equipment else line_id,
            priority='Medium',
            status='Completed',
            problem_description=text,
            work_description=text,
            corrective_action=text,
            result='Completed',
            planned_date=report.report_date,
            request_date=report.report_date,
            assigned_technician_id=technician_id,
            start_time=done_at,
            end_time=done_at,
            closing_date=done_at,
            closed_by=getattr(user, 'username', None) or 'SYSTEM',
            created_by=getattr(user, 'username', None) or 'SYSTEM',
            records_committed=True,
        )
        db.add(order)
        db.flush()
        db.add(WorkOrderAssignment(
            work_order_id=order.work_order_id,
            technician_id=technician_id,
            response='Accepted',
            assigned_at=datetime.utcnow(),
            responded_at=datetime.utcnow(),
        ))
        audit(db, user, 'AUTO_CREATE', 'WorkOrder', order.work_order_id, new={
            'source': 'Lubrication report',
            'report_id': report.report_id,
            'equipment': code,
        })
    else:
        order.work_description = text
        order.problem_description = text
        order.corrective_action = text
        order.status = 'Completed'
    record = db.query(MachineRecord).filter_by(wo_id=order.work_order_id).first()
    if record is None:
        record = MachineRecord(
            equipment_id=equipment.equipment_id if equipment else code,
            record_date=report.report_date,
            record_type='Oil change',
            wo_id=order.work_order_id,
            technician_id=technician_id,
            description=text,
            action=text,
        )
        db.add(record)
    else:
        record.description = text
        record.action = text
        record.record_date = report.report_date
    settle_oil_change_pm(db, order, report.report_date, code)
    if order.pm_id:
        record.pm_id = order.pm_id
    return order.work_order_id


@app.get('/lubrication-reports')
def lubrication_reports(db: Session = Depends(get_db), u=Depends(auth)):
    rows = lube_query(db, u).order_by(LubricationReport.report_date.desc(), LubricationReport.id.desc()).all()
    result = []
    for row in rows:
        item = lube_payload(db, row)
        item['line_count'] = len(item['lines'])
        item['work_order_ids'] = [line['work_order_id'] for line in item['lines'] if line.get('work_order_id')]
        item['equipment_codes'] = [line['equipment_code'] for line in item['lines'] if line.get('equipment_code')]
        item.pop('lines')
        result.append(item)
    return result


@app.get('/lubrication-reports/{report_id}')
def lubrication_report(report_id: str, db: Session = Depends(get_db), u=Depends(auth)):
    row = lube_query(db, u).filter(LubricationReport.report_id == report_id).first()
    if not row:
        raise HTTPException(404, 'Lubrication report not found')
    return lube_payload(db, row)


@app.put('/lubrication-reports')
def save_lubrication_report(data: LubricationSave, db: Session = Depends(get_db), u=Depends(auth)):
    if u.role == 'ADMINISTRATOR_VIEWER':
        raise HTTPException(403, 'Insufficient permission')
    if data.shift not in LUBE_SHIFTS:
        raise HTTPException(400, 'Choose a shift')
    if is_technician_account(u):
        profile = provision_technician_profile(db, u)
        if not profile:
            raise HTTPException(400, 'Your account is not linked to a technician')
        technician_id = profile.technician_id
    else:
        technician_id = (data.technician_id or '').strip()
        if not technician_id:
            raise HTTPException(400, 'Choose the lubrication technician')
    technician = db.query(Technician).filter(func.lower(Technician.technician_id) == technician_id.lower()).first()
    if not technician:
        raise HTTPException(404, 'Technician not found')
    technician_id = technician.technician_id
    row = db.query(LubricationReport).filter(
        LubricationReport.technician_id == technician_id,
        LubricationReport.report_date == data.report_date,
    ).first()
    created = row is None
    if created:
        report_id = next_year_report_id(db, LubricationReport, LubricationReport.report_id, 'LR', data.report_date.year)
        row = LubricationReport(
            report_id=report_id,
            report_date=data.report_date,
            technician_id=technician_id,
            shift=data.shift,
            day_name=LUBE_DAYS[data.report_date.weekday()],
        )
        db.add(row)
        db.flush()
    else:
        row.shift = data.shift
        row.day_name = LUBE_DAYS[data.report_date.weekday()]
    previous = db.query(LubricationLine).filter(LubricationLine.report_id == row.id).all()
    reuse = {}
    for old in previous:
        if old.work_order_id and old.work_type == 'Oil change' and old.equipment_code:
            reuse.setdefault(old.equipment_code.lower(), []).append(old.work_order_id)
    db.query(LubricationLine).filter(LubricationLine.report_id == row.id).delete()
    kept = 0
    proposed = []
    for line in data.lines:
        code = line.equipment_code.strip()
        name = line.equipment_name.strip()
        component = line.component.strip()
        quantity = line.quantity.strip()
        lubricant = line.lubricant_name.strip()
        notes = line.notes.strip()
        work_type = line.work_type.strip()
        plant_id = (line.plant_id or '').strip() or None
        line_id = (line.line_id or '').strip() or None
        if not any((code, name, component, quantity, lubricant, notes, work_type, plant_id, line_id)):
            continue
        if work_type not in LUBE_WORK_TYPES:
            raise HTTPException(400, 'Choose the work type')
        if work_type == 'Oil change' and not code:
            raise HTTPException(400, 'Enter the equipment number for an oil change')
        found = db.query(Equipment).filter(func.lower(Equipment.equipment_id) == code.lower()).first() if code else None
        if found:
            code = found.equipment_id
            name = found.name
            if not plant_id and found.plant_id:
                plant_id = found.plant_id
            if not line_id and found.line_id:
                line_id = found.line_id
        elif code:
            if not name:
                raise HTTPException(400, 'Enter the equipment name so the engineer can approve it.')
            if propose_lubrication_equipment(db, row, technician_id, code, name):
                proposed.append(code)
        if plant_id and not db.query(Plant).filter_by(plant_id=plant_id).first():
            raise HTTPException(400, 'Select a plant')
        if line_id:
            plant_line = db.query(PlantLine).filter_by(line_id=line_id).first()
            if not plant_line:
                raise HTTPException(400, 'Select a line')
            if plant_id and plant_line.plant_id != plant_id:
                raise HTTPException(400, 'The line number does not belong to the selected plant')
            if not plant_id:
                plant_id = plant_line.plant_id
        assert_technician_can_use_plant(db, technician_id, plant_id)
        work_order_id = None
        if work_type == 'Oil change':
            if not plant_id and not (found and found.plant_id):
                raise HTTPException(400, 'Select a plant before issuing the work order.')
            pooled = reuse.get(code.lower(), [])
            existing_order = pooled.pop(0) if pooled else None
            work_order_id = record_oil_change(
                db, u, row, technician_id, found, code, name, component, quantity, lubricant, notes, existing_order,
                plant_id=plant_id, line_id=line_id,
            )
        db.add(LubricationLine(
            report_id=row.id,
            sort_order=kept,
            equipment_code=code[:50],
            equipment_name=name[:150],
            plant_id=plant_id,
            line_id=line_id,
            component=component[:150],
            quantity=quantity[:40],
            lubricant_name=lubricant[:150],
            notes=notes,
            work_type=work_type,
            work_order_id=work_order_id,
        ))
        kept += 1
    if is_technician_account(u):
        row.status = 'Approved'
        row.approved_by = 'SYSTEM'
        row.approved_at = datetime.utcnow()
        for eng in db.query(User).filter(User.role.in_(list(ENGINEER)), User.is_active == True).all():
            notify(
                db,
                eng.id,
                'Lubrication report',
                f'{row.report_id} was approved by the system',
                'lubrication_report',
                row.report_id,
            )
        schedule_engineer_push(
            db,
            kind='lubrication_report',
            ref=row.report_id,
            title='تقرير زيوت وشحوم جديد',
            body=f'{row.report_id} وصل من فني التزييت.',
            url='/index.html#lubrication',
        )
    audit(db, u, 'CREATE' if created else 'UPDATE', 'LubricationReport', row.report_id, new={
        'date': str(data.report_date),
        'technician_id': technician_id,
        'lines': kept,
        'status': row.status,
    })
    db.commit()
    db.refresh(row)
    payload = lube_payload(db, row)
    payload['new_equipment'] = proposed
    return payload


def _motor_temp(value):
    text = (value or '').strip().replace(',', '.')
    if not text:
        return None
    try:
        return float(text)
    except ValueError:
        return None


def motor_equipment_index(db):
    equipment = db.query(Equipment).all()
    plants = {row.plant_id: row.name for row in db.query(Plant).all()}
    lines = {row.line_id: row for row in db.query(PlantLine).all()}
    by_code = {}
    details = {}
    for row in equipment:
        line = lines.get(row.line_id)
        line_number = '' if line is None or line.line_number is None else str(line.line_number)
        line_name = (line.name or '').strip() if line is not None else ''
        detail = {
            'equipment_id': row.equipment_id,
            'name': row.name or '',
            'label': f'{row.equipment_id} — {row.name}',
            'plant_id': row.plant_id or '',
            'plant_name': plants.get(row.plant_id) or '',
            'line_id': row.line_id or '',
            'line_number': line_number,
            'line_name': line_name or line_number,
            'section_id': row.section_id or '',
        }
        by_code[row.equipment_id.lower()] = row
        details[row.equipment_id] = detail
    return by_code, details


def motor_due_equipment(db, day):
    """Equipment due on the motor-condition sheet for this day.

    Only annual-plan tasks marked as "Motor condition" fill the form — not every
    Preventive row.
    """
    by_code, details = motor_equipment_index(db)
    inactive_plants = {row.plant_id for row in db.query(Plant).all() if row.active is False}
    chosen = []
    seen = set()

    def add(equipment):
        if equipment.plant_id and equipment.plant_id in inactive_plants:
            return
        if equipment.equipment_id in seen:
            return
        seen.add(equipment.equipment_id)
        chosen.append(details[equipment.equipment_id])

    tasks = db.query(AnnualPMDayTask).filter(AnnualPMDayTask.work_date == day).all()
    for task in tasks:
        kind = (task.maintenance_type or '').strip().lower()
        if kind not in ('motor condition', 'حالة المحرك'):
            continue
        found = by_code.get((task.machine_code or '').strip().lower())
        if found:
            add(found)
    plans = db.query(PMPlan).filter(
        PMPlan.active == True,
        PMPlan.next_due_date == day,
        PMPlan.equipment_id.isnot(None),
    ).all()
    for plan in plans:
        kind = (plan.pm_type or '').strip().lower()
        if kind not in ('motor condition', 'حالة المحرك'):
            continue
        found = by_code.get((plan.equipment_id or '').strip().lower())
        if found:
            add(found)
    chosen.sort(key=lambda row: (
        row['plant_name'].lower(),
        int(row['line_number']) if str(row['line_number']).isdigit() else 0,
        row['equipment_id'].lower(),
    ))
    return chosen


def motor_chart(db, plant_id, line_id, equipment_id, start, end):
    """Temperature and oil charts for the KPI page. This does not change the KPI equations."""
    plant_ids = None
    if plant_id:
        plant_ids = {item for item in (plant_id if isinstance(plant_id, (list, tuple, set)) else [plant_id]) if item}
        if not plant_ids:
            plant_ids = None
    rows = db.query(MotorConditionReading, MotorConditionReport).join(
        MotorConditionReport, MotorConditionReport.id == MotorConditionReading.report_id
    ).filter(
        MotorConditionReport.report_date >= start,
        MotorConditionReport.report_date <= end,
    ).all()
    by_code, details = motor_equipment_index(db)
    temp_1 = {}
    temp_2 = {}
    temp_1_meta = {}
    temp_2_meta = {}
    temp_by_equipment = {}
    level_scores = {'good': 2, 'add': 1}
    level_labels = {'good': 'Oil good', 'add': 'Needs adding'}
    condition_scores = {'good': 3, 'critical': 2, 'change': 1}
    condition_labels = {'good': 'Oil good', 'critical': 'Oil critical', 'change': 'Needs replacement'}
    level_bucket = {}
    condition_bucket = {}
    names = {}
    selected_name = ''
    if equipment_id:
        grouped_by = 'equipment'
    elif line_id:
        grouped_by = 'equipment'
    elif plant_ids and len(plant_ids) == 1:
        grouped_by = 'line'
    else:
        grouped_by = 'plant'
    recorded = 0
    for reading, report in rows:
        code = (reading.equipment_id or (reading.machine or '').split('—')[0]).strip().lower()
        found = by_code.get(code)
        if equipment_id and (not found or found.equipment_id != equipment_id):
            continue
        if plant_ids and (not found or found.plant_id not in plant_ids):
            continue
        if line_id and (not found or found.line_id != line_id):
            continue
        recorded += 1
        day = report.report_date.isoformat()
        first = _motor_temp(reading.temp_1)
        second = _motor_temp(reading.temp_2)
        if first is not None:
            temp_1.setdefault(day, []).append(first)
        if second is not None:
            temp_2.setdefault(day, []).append(second)
        if not found:
            continue
        detail = details.get(found.equipment_id) or {}
        equipment_label = detail.get('name') or detail.get('label') or found.equipment_id
        equipment_code = found.equipment_id
        short_label = f'{equipment_code} — {equipment_label}' if equipment_label and equipment_label != equipment_code else equipment_code
        if equipment_id:
            selected_name = short_label
        if grouped_by == 'equipment':
            key = found.equipment_id
            label = short_label
        elif grouped_by == 'line':
            key = found.line_id or 'unassigned'
            label = detail.get('line_name') or 'Unassigned'
        else:
            key = found.plant_id or 'unassigned'
            label = detail.get('plant_name') or 'Unassigned'
        names[key] = label or key
        samples = [value for value in (first, second) if value is not None]
        if samples:
            temp_by_equipment.setdefault(found.equipment_id, {}).setdefault(day, []).extend(samples)
            names[found.equipment_id] = short_label
        if first is not None:
            temp_1_meta.setdefault(day, []).append((first, short_label))
        if second is not None:
            temp_2_meta.setdefault(day, []).append((second, short_label))
        if reading.oil_level in level_scores:
            level_bucket.setdefault(key, {}).setdefault(day, []).append((level_scores[reading.oil_level], level_labels[reading.oil_level]))
        if reading.oil_condition in condition_scores:
            condition_bucket.setdefault(key, {}).setdefault(day, []).append((condition_scores[reading.oil_condition], condition_labels[reading.oil_condition]))
    days = sorted(set(temp_1) | set(temp_2))[-12:]

    def series(bucket, key, name):
        return {
            'id': key,
            'name': name,
            'points': [{
                'date': day,
                'hours': round(sum(bucket[day]) / len(bucket[day]), 1) if bucket.get(day) else None,
            } for day in days],
        }

    def equipment_temp_series():
        used_days = sorted({day for values in temp_by_equipment.values() for day in values})[-12:]
        chosen = sorted(
            temp_by_equipment,
            key=lambda key: (-sum(len(days) for days in temp_by_equipment[key].values()), str(names.get(key, key)).lower()),
        )[:8]
        built = []
        for key in chosen:
            points = []
            for day in used_days:
                samples = temp_by_equipment.get(key, {}).get(day) or []
                points.append({
                    'date': day,
                    'hours': round(sum(samples) / len(samples), 1) if samples else None,
                })
            built.append({'id': key, 'name': names.get(key, key), 'points': points})
        return built

    def bump_series(bucket):
        used_days = sorted({day for values in bucket.values() for day in values})[-12:]
        chosen = sorted(bucket, key=lambda key: (-len(bucket[key]), str(names.get(key, key)).lower()))[:8]
        built = []
        for key in chosen:
            points = []
            for day in used_days:
                samples = bucket.get(key, {}).get(day) or []
                if not samples:
                    points.append({'date': day, 'score': None, 'status': ''})
                    continue
                score, status = min(samples, key=lambda item: item[0])
                points.append({'date': day, 'score': score, 'status': status})
            built.append({'id': key, 'name': names.get(key, key), 'points': points})
        return built

    def sensor_series(meta, key, title):
        days = sorted(meta.keys())[-16:]
        points = []
        for day in days:
            rows = meta.get(day) or []
            if not rows:
                points.append({'date': day, 'hours': None, 'equipment': ''})
                continue
            values = [item[0] for item in rows]
            labels = []
            for _value, label in rows:
                if label and label not in labels:
                    labels.append(label)
            points.append({
                'date': day,
                'hours': round(sum(values) / len(values), 1),
                'equipment': ' · '.join(labels[:3]) + (f' +{len(labels) - 3}' if len(labels) > 3 else ''),
            })
        return {'id': key, 'name': title, 'points': points}

    # Always two lines only: Temperature 1 and Temperature 2 (Y = °C, X = date).
    temperature = [
        sensor_series(temp_1_meta, 'temp_1', 'Temperature 1'),
        sensor_series(temp_2_meta, 'temp_2', 'Temperature 2'),
    ]
    if selected_name:
        for row in temperature:
            for point in row['points']:
                if not point.get('equipment'):
                    point['equipment'] = selected_name

    equipment_labels = sorted({
        label
        for meta in (temp_1_meta, temp_2_meta)
        for rows in meta.values()
        for _value, label in rows
        if label
    })

    return {
        'readings': recorded,
        'by': grouped_by,
        'temperature': temperature,
        'equipment_names': equipment_labels[:12],
        'oil_level': bump_series(level_bucket),
        'oil_condition': bump_series(condition_bucket),
    }


def equipment_motor_history(db, equipment):
    """Temperature and oil history for one equipment page. The KPI motor chart is unchanged."""
    code = (equipment.equipment_id or '').strip().lower()
    rows = db.query(MotorConditionReading, MotorConditionReport).join(
        MotorConditionReport, MotorConditionReport.id == MotorConditionReading.report_id
    ).order_by(MotorConditionReport.report_date.asc(), MotorConditionReading.id.asc()).all()
    matched = []
    for reading, report in rows:
        linked = (reading.equipment_id or (reading.machine or '').split('—')[0]).strip().lower()
        if linked == code:
            matched.append((reading, report))
    limit = equipment.temp_limit_c
    empty = {
        'included': False,
        'temp_limit_c': limit,
        'temperature': [],
        'equipment_names': [],
        'oil_level': [],
        'oil_condition': [],
        'latest': None,
    }
    if not matched:
        return empty
    level_scores = {'good': ('Oil good', 2), 'add': ('Needs adding', 1)}
    condition_scores = {'good': ('Oil good', 3), 'critical': ('Oil critical', 2), 'change': ('Needs replacement', 1)}
    by_day = {}
    motor_name = (equipment.name or equipment.equipment_id or 'Motor').strip()
    equipment_label = f'{equipment.equipment_id} — {motor_name}' if motor_name and motor_name != equipment.equipment_id else (equipment.equipment_id or motor_name)
    for reading, report in matched:
        day = report.report_date.isoformat()
        bucket = by_day.setdefault(day, {'t1': [], 't2': [], 'level': [], 'condition': []})
        first = _motor_temp(reading.temp_1)
        second = _motor_temp(reading.temp_2)
        if first is not None:
            bucket['t1'].append(first)
        if second is not None:
            bucket['t2'].append(second)
        level = level_scores.get((reading.oil_level or '').strip())
        if level:
            bucket['level'].append(level)
        condition = condition_scores.get((reading.oil_condition or '').strip())
        if condition:
            bucket['condition'].append(condition)

    def average(values):
        if not values:
            return None
        return round(sum(values) / len(values), 1)

    def temp_series(key, name):
        days = sorted(day for day, bucket in by_day.items() if bucket['t1'] or bucket['t2'])[-16:]
        if not any(by_day[day][key] for day in days):
            return None
        points = []
        for day in days:
            value = average(by_day[day][key])
            point = {'date': day, 'hours': value, 'equipment': equipment_label}
            if value is not None and limit is not None and value > limit:
                point['high'] = True
            points.append(point)
        return {'id': key, 'name': name, 'points': points}

    def oil_series(key, name):
        days = sorted(day for day, bucket in by_day.items() if bucket[key])[-12:]
        if not days:
            return []
        points = []
        for day in days:
            label, score = min(by_day[day][key], key=lambda item: item[1])
            points.append({'date': day, 'hours': score, 'status': label})
        return [{'id': key, 'name': name, 'points': points}]

    latest_reading, latest_report = max(matched, key=lambda pair: (pair[1].report_date, pair[0].id or 0))
    temps = [value for value in (_motor_temp(latest_reading.temp_1), _motor_temp(latest_reading.temp_2)) if value is not None]
    if limit is None or not temps:
        state = ''
    elif any(value > limit for value in temps):
        state = 'high'
    else:
        state = 'within'
    level_label = level_scores.get((latest_reading.oil_level or '').strip())
    condition_label = condition_scores.get((latest_reading.oil_condition or '').strip())
    temperature = [row for row in (
        temp_series('t1', 'Temperature 1'),
        temp_series('t2', 'Temperature 2'),
    ) if row]
    return {
        'included': True,
        'temp_limit_c': limit,
        'temperature': temperature,
        'equipment_names': [equipment_label] if equipment_label else [],
        'oil_level': oil_series('level', 'Oil level'),
        'oil_condition': oil_series('condition', 'Oil condition'),
        'latest': {
            'date': latest_report.report_date.isoformat(),
            'temp_1': _motor_temp(latest_reading.temp_1),
            'temp_2': _motor_temp(latest_reading.temp_2),
            'oil_level': level_label[0] if level_label else '',
            'oil_condition': condition_label[0] if condition_label else '',
            'state': state,
        },
    }


def motor_payload(db, row):
    readings = db.query(MotorConditionReading).filter(
        MotorConditionReading.report_id == row.id
    ).order_by(MotorConditionReading.sort_order, MotorConditionReading.id).all()
    _by_code, details = motor_equipment_index(db)
    place = motor_place(row.group_key, row.place_key) or {}

    def reading_view(item):
        detail = details.get(item.equipment_id or '') or {}
        machine = item.machine or ''
        name = detail.get('name') or ''
        if not name and '—' in machine:
            name = machine.split('—', 1)[1].strip()
        return {
            'machine': detail.get('label') or machine,
            'name': name,
            'equipment_id': item.equipment_id or '',
            'plant_id': detail.get('plant_id') or '',
            'line_id': detail.get('line_id') or '',
            'section_id': detail.get('section_id') or '',
            'plant': detail.get('plant_name') or item.plant or '',
            'line_number': detail.get('line_name') or item.line_number or '',
            'temp_1': item.temp_1 or '',
            'temp_2': item.temp_2 or '',
            'oil_level': item.oil_level or '',
            'oil_condition': item.oil_condition or '',
            'inspection_time': item.inspection_time or '',
        }

    return {
        'report_id': row.report_id,
        'report_date': row.report_date.isoformat(),
        'inspection_time': row.inspection_time or '',
        'inspector_name': row.inspector_name or '',
        'group_key': row.group_key,
        'place_key': row.place_key,
        'place_title': place.get('title', ''),
        'notes': row.notes or '',
        'readings': [reading_view(item) for item in readings],
    }


@app.get('/motor-condition/catalog')
def motor_catalog(db: Session = Depends(get_db), u=Depends(role(*MOTOR))):
    payload = motor_catalog_payload()
    payload['form_no'] = form_number_map(db)['motor']
    return payload


@app.get('/motor-condition/due')
def motor_due(on: date, db: Session = Depends(get_db), u=Depends(role(*MOTOR))):
    return motor_due_equipment(db, on)


def _quantity_number(value):
    text = (value or '').strip().replace(',', '.')
    token = ''
    for char in text:
        if char.isdigit() or char == '.' or (char == '-' and not token):
            token += char
        elif token:
            break
    if not token or token in ('.', '-'):
        return None
    try:
        number = float(token)
    except ValueError:
        return None
    if number < 0:
        return None
    return number


def _shown_amount(value):
    number = round(float(value), 3)
    if number == int(number):
        return int(number)
    return number


def motor_highlights(db, plant_id='', line_id='', section_id='', equipment_id=''):
    """Hottest motors, plus the machines that used the most oil and grease."""
    plant_id = (plant_id or '').strip()
    line_id = (line_id or '').strip()
    section_id = (section_id or '').strip()
    equipment_id = (equipment_id or '').strip()
    equipment = {row.equipment_id.lower(): row for row in db.query(Equipment).all()}

    def in_scope(known, code):
        identity = known.equipment_id if known else code
        if equipment_id and identity != equipment_id:
            return False
        if known is None:
            return not (plant_id or line_id or section_id)
        if plant_id and (known.plant_id or '') != plant_id:
            return False
        if line_id and (known.line_id or '') != line_id:
            return False
        if section_id and (known.section_id or '') != section_id:
            return False
        return True

    peaks = {}
    readings = db.query(MotorConditionReading).all()
    for reading in readings:
        code = (reading.equipment_id or (reading.machine or '').split('—')[0]).strip()
        if not code:
            continue
        known = equipment.get(code.lower())
        if not in_scope(known, code):
            continue
        temps = [value for value in (_motor_temp(reading.temp_1), _motor_temp(reading.temp_2)) if value is not None]
        if not temps:
            continue
        peak = max(temps)
        name = (known.name if known else '') or (reading.machine or '').strip() or code
        slot = peaks.get(code.lower())
        if slot is None or peak > slot['temperature']:
            peaks[code.lower()] = {
                'equipment_id': known.equipment_id if known else code,
                'name': name,
                'temperature': _shown_amount(peak),
            }
    ranked = sorted(peaks.values(), key=lambda item: (-float(item['temperature']), item['name'].lower()))

    def consume(work_type):
        totals = {}
        lines = db.query(LubricationLine).filter(LubricationLine.work_type == work_type).all()
        for line in lines:
            code = (line.equipment_code or '').strip()
            if not code:
                continue
            known = equipment.get(code.lower())
            if not in_scope(known, code):
                continue
            slot = totals.setdefault(code.lower(), {
                'equipment_id': known.equipment_id if known else code,
                'name': (known.name if known else '') or (line.equipment_name or '').strip() or code,
                'quantity': 0.0,
                'times': 0,
            })
            slot['times'] += 1
            amount = _quantity_number(line.quantity)
            if amount:
                slot['quantity'] += amount
        if not totals:
            return None
        winner = sorted(totals.values(), key=lambda item: (-item['quantity'], -item['times'], item['name'].lower()))[0]
        if winner['quantity'] <= 0 and winner['times'] <= 0:
            return None
        return {
            'equipment_id': winner['equipment_id'],
            'name': winner['name'],
            'quantity': _shown_amount(winner['quantity']) if winner['quantity'] else None,
            'times': winner['times'],
        }

    return {
        'hottest': ranked[0] if ranked else None,
        'hottest_five': ranked[:5],
        'most_oil': consume('Oil change'),
        'most_grease': consume('Grease change'),
    }


@app.get('/motor-condition/highlights')
def motor_condition_highlights(
    plant_id: str = '',
    line_id: str = '',
    section_id: str = '',
    equipment_id: str = '',
    db: Session = Depends(get_db),
    u=Depends(role(*MOTOR)),
):
    return motor_highlights(db, plant_id, line_id, section_id, equipment_id)


def motor_sheet_summaries(db):
    """Daily motor reports for the list on the motor page."""
    rows = db.query(MotorConditionReport).order_by(
        MotorConditionReport.report_date.desc(), MotorConditionReport.id.desc()
    ).limit(1000).all()
    ids = [row.id for row in rows]
    grouped = {}
    if ids:
        readings = db.query(MotorConditionReading).filter(
            MotorConditionReading.report_id.in_(ids)
        ).order_by(MotorConditionReading.sort_order, MotorConditionReading.id).all()
        for reading in readings:
            grouped.setdefault(reading.report_id, []).append(reading)
    _by_code, details = motor_equipment_index(db)
    payload = []
    for row in rows:
        equipment = []
        plants = []
        lines = []
        equipment_ids = []
        plant_ids = []
        line_ids = []
        section_ids = []
        for item in grouped.get(row.id, []):
            label = (item.machine or item.equipment_id or '').strip()
            if label and label not in equipment:
                equipment.append(label)
            plant = (item.plant or '').strip()
            if plant and plant not in plants:
                plants.append(plant)
            line_number = (item.line_number or '').strip()
            if line_number and line_number not in lines:
                lines.append(line_number)
            code = (item.equipment_id or '').strip()
            detail = details.get(code) or {}
            identity = detail.get('equipment_id') or code
            if identity and identity not in equipment_ids:
                equipment_ids.append(identity)
            plant_key = detail.get('plant_id') or ''
            if plant_key and plant_key not in plant_ids:
                plant_ids.append(plant_key)
            line_key = detail.get('line_id') or ''
            if line_key and line_key not in line_ids:
                line_ids.append(line_key)
            section_key = detail.get('section_id') or ''
            if section_key and section_key not in section_ids:
                section_ids.append(section_key)
        payload.append({
            'report_id': row.report_id,
            'report_date': row.report_date.isoformat(),
            'inspection_time': row.inspection_time or '',
            'inspector_name': row.inspector_name or '',
            'group_key': row.group_key,
            'place_key': row.place_key,
            'equipment': equipment,
            'plants': plants,
            'lines': lines,
            'equipment_ids': equipment_ids,
            'plant_ids': plant_ids,
            'line_ids': line_ids,
            'section_ids': section_ids,
        })
    return payload


@app.get('/motor-condition')
def motor_sheets(db: Session = Depends(get_db), u=Depends(role(*MOTOR))):
    return motor_sheet_summaries(db)


@app.get('/motor-condition/{report_id}')
def motor_sheet(report_id: str, db: Session = Depends(get_db), u=Depends(role(*MOTOR))):
    row = db.query(MotorConditionReport).filter(MotorConditionReport.report_id == report_id).first()
    if not row:
        raise HTTPException(404, 'Motor condition sheet not found')
    return motor_payload(db, row)


def plant_today():
    """The plant day runs until midnight in Baghdad (UTC+3)."""
    return datetime.now(timezone(timedelta(hours=3))).date()


@app.put('/motor-condition')
def save_motor_sheet(data: MotorConditionSave, db: Session = Depends(get_db), u=Depends(role(*MOTOR))):
    if data.report_date != plant_today():
        raise HTTPException(400, "This day's report is closed. A new form opens at 12:00 AM.")
    if not motor_sheet_allowed(data.group_key, data.place_key):
        raise HTTPException(400, 'Choose a group from the form')
    incoming = []
    seen = set()
    by_code, details = motor_equipment_index(db)
    for reading in data.readings:
        code = (reading.equipment_id or (reading.machine or '').split('—')[0]).strip()
        found = by_code.get(code.lower())
        if not found:
            raise HTTPException(400, 'This equipment is not in the system')
        if found.equipment_id in seen:
            continue
        seen.add(found.equipment_id)
        detail = details[found.equipment_id]
        temp_1 = (reading.temp_1 or '').strip()[:20]
        temp_2 = (reading.temp_2 or '').strip()[:20]
        oil_level = (reading.oil_level or '').strip()
        oil_condition = (reading.oil_condition or '').strip()
        checked_at = (reading.inspection_time or '').strip()[:8]
        if not any((temp_1, temp_2, oil_level, oil_condition, checked_at)):
            continue
        if oil_level not in OIL_LEVELS or oil_condition not in OIL_CONDITIONS:
            raise HTTPException(400, 'Choose an oil level and oil condition from the list')
        incoming.append((detail['label'], detail['plant_name'], detail['line_number'], temp_1, temp_2, oil_level, oil_condition, checked_at, found.equipment_id))
    if len(incoming) > 120:
        raise HTTPException(400, 'The sheet holds 120 equipment rows')
    clock = (data.inspection_time or '').strip()[:8]
    inspector = (data.inspector_name or '').strip()[:150] or (u.full_name or u.username)
    notes = (data.notes or '').strip()[:4000]
    row = db.query(MotorConditionReport).filter(
        MotorConditionReport.group_key == data.group_key,
        MotorConditionReport.place_key == data.place_key,
        MotorConditionReport.report_date == data.report_date,
    ).first()
    created = row is None
    if created:
        number = db.query(MotorConditionReport).count() + 1
        report_id = f'MC-{data.report_date.year}-{number:05d}'
        while db.query(MotorConditionReport).filter(MotorConditionReport.report_id == report_id).first():
            number += 1
            report_id = f'MC-{data.report_date.year}-{number:05d}'
        row = MotorConditionReport(
            report_id=report_id,
            report_date=data.report_date,
            group_key=data.group_key,
            place_key=data.place_key,
            created_by=u.username,
        )
        db.add(row)
        db.flush()
    row.inspection_time = clock
    row.inspector_name = inspector
    row.notes = notes
    db.query(MotorConditionReading).filter(MotorConditionReading.report_id == row.id).delete()
    for index, item in enumerate(incoming):
        machine, plant, line_number, temp_1, temp_2, oil_level, oil_condition, checked_at, equipment_id = item
        db.add(MotorConditionReading(
            report_id=row.id,
            sort_order=index,
            machine=machine,
            equipment_id=equipment_id,
            plant=plant,
            line_number=line_number,
            temp_1=temp_1,
            temp_2=temp_2,
            oil_level=oil_level,
            oil_condition=oil_condition,
            inspection_time=checked_at,
        ))
    audit(db, u, 'CREATE' if created else 'UPDATE', 'MotorConditionReport', row.report_id, new={
        'date': str(data.report_date),
        'group': data.group_key,
        'place': data.place_key,
        'readings': len(incoming),
    })
    db.commit()
    db.refresh(row)
    return motor_payload(db, row)


@app.delete('/motor-condition/{report_id}')
def delete_motor_sheet(report_id: str, db: Session = Depends(get_db), u=Depends(role(*ENGINEER))):
    row = db.query(MotorConditionReport).filter(MotorConditionReport.report_id == report_id).first()
    if not row:
        raise HTTPException(404, 'Motor condition sheet not found')
    db.query(MotorConditionReading).filter(MotorConditionReading.report_id == row.id).delete(synchronize_session=False)
    db.delete(row)
    audit(db, u, 'DELETE', 'MotorConditionReport', report_id)
    db.commit()
    return {'ok': True}


@app.get('/dashboard')
def dashboard(db:Session=Depends(get_db),u=Depends(auth)):
    today=date.today(); wo_total=db.query(func.count(WorkOrder.id)).filter(WorkOrder.work_order_number.isnot(None)).scalar() or 0; open_wo=db.query(func.count(WorkOrder.id)).filter(WorkOrder.work_order_number.isnot(None),WorkOrder.status.notin_(['Closed','Cancelled'])).scalar() or 0
    overdue=db.query(func.count(WorkOrder.id)).filter(WorkOrder.work_order_number.isnot(None),WorkOrder.planned_date<today,WorkOrder.status.notin_(['Closed','Cancelled'])).scalar() or 0
    pm_due=db.query(func.count(PMPlan.id)).filter(PMPlan.active==True,PMPlan.next_due_date<=today+timedelta(days=1)).scalar() or 0
    pm_over=db.query(func.count(PMPlan.id)).filter(PMPlan.active==True,PMPlan.next_due_date<today).scalar() or 0
    eq={s:db.query(func.count(Equipment.id)).filter(Equipment.status==s).scalar() or 0 for s in EQUIPMENT_STATUSES}
    return {'equipment':db.query(func.count(Equipment.id)).scalar() or 0,'open_work_orders':open_wo,'work_orders_total':wo_total,'overdue_work_orders':overdue,'technicians':db.query(func.count(Technician.id)).filter(Technician.status=='Active').scalar() or 0,'daily_reports':db.query(func.count(DailyReport.id)).scalar() or 0,'pm_due':pm_due,'pm_overdue':pm_over,'equipment_status':eq}

@app.post('/seed')
def seed(db:Session=Depends(get_db)):
    created = bootstrap_system(db)
    return {'ok': True, 'message': 'Bootstrap account and baseline CMMS data created' if created else 'System already initialized or bootstrap is disabled'}

# The web app is served by the same FastAPI host as the API. This avoids a
# separate frontend server and lets browser calls use one trusted origin.
web_root = Path(os.getenv('WEB_ROOT', '/app/web'))

@app.get('/manifest.webmanifest', include_in_schema=False)
def web_manifest():
    return FileResponse(web_root / 'manifest.webmanifest', media_type='application/manifest+json')

@app.get('/sw.js', include_in_schema=False)
def service_worker():
    return FileResponse(
        web_root / 'sw.js',
        media_type='application/javascript',
        headers={'Cache-Control': 'no-cache', 'Service-Worker-Allowed': '/'},
    )

if web_root.exists():
    app.mount('/', StaticFiles(directory=web_root, html=True), name='web')
