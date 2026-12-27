import { CalendarDays, Clock, Gift, MapPin, Navigation } from 'lucide-react';

/** What the super admin fills in for the event-day message (all optional except the name). */
export type EventAnnouncement = {
  id: string;
  name: string;
  venue: string;
  startsOn: string;
  endsOn: string;
  homeMessage: string;
  stall: string;
  mapUrl: string;
  timings: string;
  highlight: string;
};

const dayFormat = new Intl.DateTimeFormat('en-IN', {
  day: 'numeric',
  month: 'short',
  year: 'numeric',
});
const parse = (value: string) => new Date(`${value}T00:00:00`);
/** "27 Dec 2026", or "27 Dec 2026 – 29 Dec 2026" for a multi-day event. */
export function eventDates(event: Pick<EventAnnouncement, 'startsOn' | 'endsOn'>) {
  if (!event.startsOn) return '';
  const starts = dayFormat.format(parse(event.startsOn));
  return event.endsOn && event.endsOn !== event.startsOn
    ? `${starts} – ${dayFormat.format(parse(event.endsOn))}`
    : starts;
}
const place = (event: EventAnnouncement) => [event.stall, event.venue].filter(Boolean).join(', ');
/** Only https links are ever shown as a directions button. */
const safeMap = (url: string) => (/^https:\/\//i.test(url) ? url : '');

/** One line for the shop's top strip. */
export function eventLine(event: EventAnnouncement) {
  return [`Tiny Kars is at ${event.name}`, place(event), eventDates(event)]
    .filter(Boolean)
    .join(' · ');
}

/** The event-day message, built from the super admin's details. Used on the home page and as a preview. */
export function EventMessage({ event }: { event: EventAnnouncement }) {
  const map = safeMap(event.mapUrl);
  return (
    <div className="event-message">
      <p className="event-message-lead">
        Come and see us in person at <b>{event.name}</b>!
      </p>
      <ul>
        {eventDates(event) && (
          <li>
            <CalendarDays size={16} aria-hidden="true" /> {eventDates(event)}
          </li>
        )}
        {place(event) && (
          <li>
            <MapPin size={16} aria-hidden="true" /> {place(event)}
          </li>
        )}
        {event.timings && (
          <li>
            <Clock size={16} aria-hidden="true" /> {event.timings}
          </li>
        )}
        {event.highlight && (
          <li>
            <Gift size={16} aria-hidden="true" /> {event.highlight}
          </li>
        )}
      </ul>
      {event.homeMessage && <p className="event-message-note">{event.homeMessage}</p>}
      {map && (
        <a className="btn btn-small" href={map} target="_blank" rel="noopener noreferrer">
          <Navigation size={15} /> Get directions
        </a>
      )}
    </div>
  );
}
