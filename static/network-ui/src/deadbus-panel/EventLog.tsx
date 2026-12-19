import { useCallback, useEffect, useRef, useState } from 'react';
import { invoke } from '@forge/bridge';
import type { Result } from '../../../../src/shared/result';
import type { JobEventLog, JobSnapshot } from '../../../../src/shared/types';
import { StatusBanner, type BannerState } from '../shared/StatusBanner';
import { actionBanner, requestFailedBanner } from './actionBanner';
import { EmptyState } from './EmptyState';
import { describeEvent, EVENT_TYPES, type EventTypeId } from './eventText';
import { When } from './When';

const LOAD_ERROR_TITLE = 'Could not load the event log';

/** Screen 14: everything that happened on this work order, newest first. */
export function EventLog({ snapshot }: { snapshot: JobSnapshot }) {
  const [log, setLog] = useState<JobEventLog | null>(null);
  const [banner, setBanner] = useState<BannerState | null>(null);
  const [type, setType] = useState<EventTypeId | ''>('');
  const [person, setPerson] = useState<string>('');
  const requestRef = useRef<number>(0);

  const loadLog = useCallback(async () => {
    const request = ++requestRef.current;
    let failure: BannerState | null;
    try {
      const res = (await invoke('getJobEvents')) as Result<JobEventLog>;
      if (request !== requestRef.current) return;
      if (res.ok) {
        setLog(res.data);
        failure = null;
      } else {
        // Access is gone, so no entry may stay on screen.
        if (res.code === 'FORBIDDEN') setLog(null);
        failure = actionBanner(res, LOAD_ERROR_TITLE);
      }
    } catch {
      if (request !== requestRef.current) return;
      failure = requestFailedBanner(LOAD_ERROR_TITLE);
    }
    setBanner(failure);
  }, []);

  // A reloaded work order may have new entries.
  useEffect(() => {
    void loadLog();
    return () => {
      requestRef.current += 1;
    };
  }, [loadLog, snapshot]);

  const events = log?.events ?? [];
  const nameOf = (id: string) => log?.people[id] ?? 'Former user';
  const actors = [...new Set(events.map((event) => event.actor))].sort((a, b) =>
    nameOf(a).localeCompare(nameOf(b)),
  );
  // Someone can drop off the list when newer entries push theirs out.
  const activePerson = actors.includes(person) ? person : '';
  const shown = events
    .map((event) => ({ event, text: describeEvent(event, snapshot.devices, nameOf) }))
    .filter(
      ({ event, text }) =>
        (type === '' || text.types.includes(type)) &&
        (activePerson === '' || event.actor === activePerson),
    );

  return (
    <section className="db-panel-section" data-testid="event-log">
      <div className="db-panel-heading-row">
        <h2 className="db-panel-heading">Event log</h2>
        {events.length > 0 ? (
          <div className="db-log-filters">
            <div className="db-log-filter">
              <label className="db-field-label" htmlFor="db-log-type">
                Type
              </label>
              <select
                id="db-log-type"
                className="db-input db-select"
                value={type}
                onChange={(event) => setType(event.target.value as EventTypeId | '')}
                data-testid="log-type"
              >
                <option value="">All</option>
                {EVENT_TYPES.map((item) => (
                  <option key={item.id} value={item.id}>
                    {item.label}
                  </option>
                ))}
              </select>
            </div>
            <div className="db-log-filter">
              <label className="db-field-label" htmlFor="db-log-person">
                Person
              </label>
              <select
                id="db-log-person"
                className="db-input db-select"
                value={activePerson}
                onChange={(event) => setPerson(event.target.value)}
                data-testid="log-person"
              >
                <option value="">All</option>
                {actors.map((id) => (
                  <option key={id} value={id}>
                    {nameOf(id)}
                  </option>
                ))}
              </select>
            </div>
          </div>
        ) : null}
      </div>

      <StatusBanner banner={banner} onReload={() => void loadLog()} />

      {log === null ? (
        banner === null ? (
          <div className="db-loading-card" role="status" data-testid="log-loading">
            <p className="db-loading-text">Loading event log...</p>
          </div>
        ) : null
      ) : events.length === 0 ? (
        <EmptyState
          testId="no-events-state"
          title="No events recorded for this work order yet."
          body="Set a work zone or record a lock, test for dead or ground to start the event log. All changes are recorded automatically."
        />
      ) : (
        <>
          {log.total > events.length ? (
            <p className="db-panel-note" data-testid="log-truncated">
              Showing the newest {events.length} of {log.total} entries. Filters search
              only these.
            </p>
          ) : null}
          {shown.length > 0 ? (
            <div
              className="db-log-scroll"
              role="region"
              aria-label="Event log entries"
              tabIndex={0}
            >
              <ol className="db-log-list" data-testid="log-list">
                {shown.map(({ event, text }) => (
                  <li
                    key={event.id}
                    className="db-log-entry"
                    data-testid="log-entry"
                    data-kind={event.kind}
                  >
                    <span className="db-log-time">
                      <When at={event.at} />
                    </span>
                    <span className="db-log-event">{text.title}</span>
                    <span>{nameOf(event.actor)}</span>
                    <span>{text.equipment}</span>
                    {text.details.length > 0 ? (
                      <span className="db-log-detail">{text.details.join(' ')}</span>
                    ) : null}
                  </li>
                ))}
              </ol>
            </div>
          ) : (
            <p className="db-panel-text" data-testid="log-no-match">
              No entries match these filters. Set Type or Person back to All.
            </p>
          )}
          <p className="db-panel-note">
            Append-only record. Entries cannot be edited or deleted.
          </p>
        </>
      )}
    </section>
  );
}
