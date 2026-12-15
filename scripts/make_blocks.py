"""Build web/blocks.json from PEVA's public Google Calendar ("PEVA Practices/Tryouts").

Run by the Pages workflow: browsers can't read the calendar directly because Google sends no CORS headers.
The app uses the entries to label each livestream block (B Block, D Block, Boys, ...).
"""
import datetime as dt
import json
import sys
import urllib.parse
import urllib.request

import icalendar
import recurring_ical_events

CID = 'c_6il18c6il1n4v6o9kvgn2i3ups@group.calendar.google.com'
URL = f'https://calendar.google.com/calendar/ical/{urllib.parse.quote(CID)}/public/basic.ics'
out = sys.argv[1] if len(sys.argv) > 1 else 'web/blocks.json'

raw = urllib.request.urlopen(URL, timeout=60).read()
cal = icalendar.Calendar.from_ical(raw)
today = dt.date.today()
lo, hi = today - dt.timedelta(days=420), today + dt.timedelta(days=420)
utc = dt.timezone.utc
items = []
for e in recurring_ical_events.of(cal).between(lo, hi):
    s, f = e['DTSTART'].dt, e['DTEND'].dt
    if not isinstance(s, dt.datetime) or not isinstance(f, dt.datetime):
        continue  # all-day notes (breaks etc.)
    name = ' '.join(str(e.get('SUMMARY') or '').split())
    if not name:
        continue
    items.append({'s': s.astimezone(utc).strftime('%Y-%m-%dT%H:%M:%SZ'),
                  'e': f.astimezone(utc).strftime('%Y-%m-%dT%H:%M:%SZ'), 'n': name})
items.sort(key=lambda x: x['s'])
doc = {'updated': dt.datetime.now(utc).strftime('%Y-%m-%dT%H:%M:%SZ'), 'blocks': items}
with open(out, 'w', encoding='utf-8') as fh:
    json.dump(doc, fh, separators=(',', ':'))
print(f'{len(items)} blocks -> {out}')
