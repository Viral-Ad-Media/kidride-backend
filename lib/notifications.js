const { supabaseAdmin } = require('../config/supabase');
const { notifyRide } = require('./push');
const { sendWebPush } = require('./webPush');
const { fetchGuardianProfiles } = require('./guardians');
const { memberIdsForRide } = require('./carpools');

// Ride notifications: one row per recipient in public.notifications (the bell
// in the app) and, when RESEND_API_KEY is set and the user has not switched
// email off, an email through Resend. Everything is awaited and never throws,
// so a notification problem cannot fail the ride update that caused it.

const FRONTEND_URL = (process.env.FRONTEND_URLS || '').split(',').map((s) => s.trim()).filter(Boolean)[0] || 'http://localhost:3001';
const EMAIL_FROM = process.env.EMAIL_FROM || 'KidRide <onboarding@resend.dev>';

const firstName = (name) => (name || '').trim().split(/\s+/)[0] || '';
const money = (amount, currency = 'USD') => (Number(amount) > 0 ? new Intl.NumberFormat('en-US', { style: 'currency', currency }).format(Number(amount)) : '');
const earnings = (ride) => money(ride.driver_earnings ?? ride.price, ride.currency || 'USD');

// What each ride event says to the parent and to the driver. `child` is the
// child's first name, `driver` the driver's first name.
const MESSAGES = {
  booked: ({ child, ride }) => ({
    parent: ride.is_scheduled
      ? { title: `Ride booked for ${child}`, body: `Pickup at ${ride.pickup_location}. We will find a driver closer to the time.` }
      : { title: `Finding a driver for ${child}`, body: `Pickup at ${ride.pickup_location}. We will let you know as soon as a driver accepts.` }
  }),
  driver_assigned: ({ child, driver, ride }) => ({
    parent: { title: `${driver} is on the way`, body: `${driver} accepted ${child}'s ride and is heading to ${ride.pickup_location}. Trip code ${ride.trip_code}.` },
    driver: { title: `Trip confirmed: ${child}`, body: `Pickup at ${ride.pickup_location}, drop-off at ${ride.dropoff_location}. Ask for the trip code before the child gets in; you enter it to start the trip.` }
  }),
  driver_arrived_at_pickup: ({ child, driver, ride }) => ({
    parent: { title: `${driver} has arrived`, body: `${driver} is at ${ride.pickup_location} for ${child}. Trip code ${ride.trip_code}.` }
  }),
  child_picked_up: ({ child, driver, ride }) => ({
    parent: { title: `${child} ${child.includes(' and ') ? 'are' : 'is'} in the car`, body: ride.stops?.length
      ? `${driver} has picked up ${child} and is heading to the first stop, ${ride.stops[0].address}. ${ride.stops.length + 1} drop-off points in all.`
      : `${driver} has picked up ${child} and is heading to ${ride.dropoff_location}.` }
  }),
  // Extra stops. `details.stop` is the stop, `details.names` who got out there.
  stop_arrived: ({ driver, details }) => ({
    parent: { title: `Arrived at stop ${details.stop.index + 1} of ${details.total}`, body: `${driver} is at ${details.stop.address}${details.names ? ` with ${details.names}` : ''}.` }
  }),
  stop_completed: ({ child, driver, ride, details }) => {
    const next = ride.stops?.[details.stop.index + 1];
    const then = next ? `Next: ${next.address}.` : `Next: the drop-off at ${ride.dropoff_location}.`;
    return {
      parent: details.names
        ? { title: `${details.names} dropped off`, body: `${driver} dropped off ${details.names} at ${details.stop.address} (stop ${details.stop.index + 1} of ${details.total}). ${then}` }
        : { title: `Stop ${details.stop.index + 1} of ${details.total} done`, body: `${driver} finished the stop at ${details.stop.address} with ${child}. ${then}` }
    };
  },
  completed: ({ child, ride }) => ({
    parent: { title: `${child} ${child.includes(' and ') ? 'have' : 'has'} arrived`, body: `${child} ${child.includes(' and ') ? 'were' : 'was'} dropped off at ${ride.dropoff_location}. Open the ride to rate the driver.` },
    driver: { title: 'Trip complete', body: `${child}'s ride is done${earnings(ride) ? `. ${earnings(ride)} added to your earnings` : ''}.` }
  }),
  cancelled: ({ child, ride }) => ({
    parent: { title: `${child}'s ride was cancelled`, body: `The ride from ${ride.pickup_location} is cancelled.${Number(ride.cancellation_fee) > 0 ? ` A ${money(ride.cancellation_fee, ride.currency || 'USD')} cancellation fee applies.` : ''} You can book again any time.` },
    driver: { title: 'Ride cancelled', body: `The ride from ${ride.pickup_location} was cancelled.` }
  }),
  // Safety events. `details` comes from the incident; admins get every one.
  sos: ({ child, driver, ride, details }) => {
    const by = details.reporterRole === 'driver' ? driver : details.reporterRole === 'parent' ? 'The parent' : 'Someone';
    const alert = { title: `SOS on ${child}'s ride`, body: `${by} pressed SOS at ${clock(details.at)}${details.where ? ` near ${details.where}` : ''}. Ride from ${ride.pickup_location} to ${ride.dropoff_location}, trip code ${ride.trip_code}. Contact both sides now.` };
    // A parent's SOS goes only to support, never to the driver.
    return details.reporterRole === 'driver'
      ? { admin: alert, parent: { title: `${driver} pressed SOS`, body: `${driver} raised an SOS on ${child}'s ride. KidRide support has been alerted and will contact you. If anyone is in danger, call 911.` } }
      : { admin: alert };
  },
  trip_code: ({ child, driver, ride, details }) => {
    const tries = `${details.attempt} of ${details.maxAttempts} tries`;
    return {
      parent: details.locked
        ? { title: 'Pickup locked: trip code', body: `${driver} entered the wrong trip code too many times for ${child}. Do not let ${child} get in. KidRide support will contact you.` }
        : { title: 'Wrong trip code entered', body: `${driver} entered a code that does not match for ${child}'s pickup (${tries}). Do not let ${child} get in until the code matches.` },
      admin: { title: details.locked ? 'Pickup locked: trip code' : 'Trip code mismatch', body: `${driver} entered a wrong trip code for ${child} at ${ride.pickup_location} (${tries}).${details.locked ? ' The pickup is locked until support moves the ride on.' : ''}` }
    };
  },
  off_route: ({ child, driver, details }) => ({
    parent: { title: `${child}'s car is off the expected route`, body: `${driver} is about ${details.milesFromRoute} mi from the direct route to the drop-off. KidRide support has been alerted. You can call ${driver} from the tracking screen.` },
    admin: { title: 'Off route', body: `${driver} is about ${details.milesFromRoute} mi from the route with ${child} onboard (limit ${details.thresholdMiles} mi).` }
  }),
  stalled: ({ child, driver, details }) => ({
    parent: { title: `${child}'s car has stopped`, body: `The car has not moved for ${details.stoppedMinutes} minutes on the way to the drop-off. KidRide support has been alerted. You can call ${driver} from the tracking screen.` },
    admin: { title: 'Car stopped', body: `${driver} has not moved for ${details.stoppedMinutes} minutes with ${child} onboard (limit ${details.thresholdMinutes} min).` }
  }),
  overshoot: ({ child, driver, ride, details }) => ({
    parent: { title: `${child}'s car went past the drop-off`, body: `${driver} reached ${ride.dropoff_location} but is now about ${details.metersPastDropoff} m away with ${child} still onboard. KidRide support has been alerted. You can call ${driver} from the tracking screen.` },
    admin: { title: 'Drove past the drop-off', body: `${driver} came within ${details.closestMeters} m of the drop-off and is now ${details.metersPastDropoff} m away with ${child} onboard. Re-verification requested.` }
  }),
  running_late: ({ child, driver, ride, details }) => ({
    parent: { title: `${child}'s drop-off is running late`, body: `The trip to ${ride.dropoff_location} has taken ${details.elapsedMinutes} minutes so far; about ${details.expectedMinutes} were expected.${details.minutesLeft ? ` Roughly ${details.minutesLeft} more minutes to go.` : ''} You can follow the car or call ${driver} from the tracking screen.` },
    admin: { title: 'Ride running late', body: `${driver}'s trip with ${child} has taken ${details.elapsedMinutes} min (expected about ${details.expectedMinutes}).` }
  }),
  frequent_stops: ({ child, driver, details }) => ({
    admin: { title: 'Frequent stops', body: `${driver} has made ${details.stops} stops of ${Math.round(details.minSeconds / 60)}+ min with ${child} onboard (limit ${details.limit}).` }
  }),
  gps_jump: ({ child, driver, details }) => ({
    admin: { title: 'Impossible GPS jump', body: `${driver}'s position jumped ${details.km} km in ${details.seconds} s (${details.kph} km/h) with ${child} onboard. Possible location spoofing; re-verification requested.` }
  }),
  // Ratings. `details` carries the stars, tag labels and (for admins) the driver's average.
  compliment: ({ child, details }) => ({
    driver: { title: `New compliment: ${details.labels[0]}`, body: `A family rated ${child}'s ride ${details.stars} stars${details.labels.length ? ` and said: ${details.labels.join(', ')}` : ''}. Keep it up!` }
  }),
  rating_low: ({ child, driver, ride, details }) => ({
    admin: { title: details.review ? `Review ${driver}'s rating` : `${details.stars}-star ride for ${driver}`, body: `${child}'s ride from ${ride.pickup_location} got ${details.stars} star${details.stars === 1 ? '' : 's'}${details.labels.length ? ` (${details.labels.join(', ')})` : ''}. ${driver}'s average is now ${details.average ?? 'n/a'} over ${details.count} rating${details.count === 1 ? '' : 's'}.${details.review ? ' That is below the review line; check recent trips and consider re-verifying the driver.' : ''}` }
  }),
  no_show: ({ child, driver, ride }) => ({
    parent: { title: `${child} ${child.includes(' and ') ? 'were' : 'was'} not at the pickup`, body: `${driver} waited at ${ride.pickup_location} and ${child} did not come. The ride is cancelled${Number(ride.cancellation_fee) > 0 ? ` and a ${money(ride.cancellation_fee, ride.currency || 'USD')} no-show fee applies` : ''}.` },
    driver: { title: 'No-show recorded', body: `${child}'s ride from ${ride.pickup_location} is cancelled as a no-show.` }
  }),
  payment_failed: ({ child, ride, details }) => ({
    parent: { title: 'Payment did not go through', body: `We could not charge your card ${money(details.amount, ride.currency || 'USD')} for ${child}'s ride from ${ride.pickup_location}${details.reason ? ` (${details.reason})` : ''}. Open Rides to update your card and pay.` }
  }),
  payment_action_required: ({ child, ride, details }) => ({
    parent: { title: 'Confirm your payment', body: `Your bank needs you to confirm the ${money(details.amount, ride.currency || 'USD')} payment for ${child}'s ride. Open Rides and tap Confirm payment.` }
  })
};

const clock = (iso) => new Date(iso || Date.now()).toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit', timeZone: process.env.APP_TIMEZONE || 'America/New_York' });

// "Ava", "Ava and Leo", "Ava, Leo and Mia": the ride's children by first name, in booking order.
const childNames = (ride, rows, ids) => {
  const byId = new Map((rows || []).map((row) => [row.id, firstName(row.name)]));
  const names = (ids || (ride.child_ids?.length ? ride.child_ids : [ride.child_id])).map((id) => byId.get(id)).filter(Boolean);
  return names.length > 1 ? `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}` : names[0] || '';
};

// Trip news that the other families of a carpool hear as well as the parent who booked.
// Payments, ratings and what only support needs to know stay with the booking parent.
const SHARED_EVENTS = new Set(['booked', 'driver_assigned', 'driver_arrived_at_pickup', 'child_picked_up', 'completed', 'cancelled', 'no_show', 'running_late', 'sos', 'trip_code', 'off_route', 'stalled', 'overshoot', 'stop_arrived', 'stop_completed']);

const loadContext = async (ride, withAdmins, sharing = []) => {
  const ids = [ride.parent_id, ride.driver_id, ...sharing].filter(Boolean);
  const [{ data: profiles }, { data: child }, { data: admins }] = await Promise.all([
    supabaseAdmin.from('profiles').select('id, name, email, notify_email').in('id', ids),
    ride.child_id ? supabaseAdmin.from('children').select('id, name').in('id', ride.child_ids?.length ? ride.child_ids : [ride.child_id]) : Promise.resolve({ data: [] }),
    withAdmins ? supabaseAdmin.from('profiles').select('id, name, email, notify_email').eq('role', 'admin').eq('is_blocked', false) : Promise.resolve({ data: [] })
  ]);
  const byId = new Map((profiles || []).map((p) => [p.id, p]));
  // A second guardian gets every alert the parent gets. With a carpool, every
  // family in the car (and their guardians) is told what the booking parent is told.
  const families = [ride.parent_id, ...sharing].filter(Boolean);
  const guardians = (await Promise.all(families.map((id) => fetchGuardianProfiles(supabaseAdmin, id)))).flat();
  const seen = new Set();
  const parents = [...families.map((id) => byId.get(id)), ...guardians]
    .filter((p) => p && p.id !== ride.driver_id && !seen.has(p.id) && seen.add(p.id));
  return {
    parent: parents,
    driver: ride.driver_id ? byId.get(ride.driver_id) || null : null,
    admin: admins || [],
    child: childNames(ride, child) || 'your child',
    // Children named on a stop event (who gets out at that stop).
    names: (ids) => (ids?.length ? childNames(ride, child, ids) : '')
  };
};

const emailHtml = (title, body, link) => `
  <div style="font-family:'Plus Jakarta Sans',Segoe UI,Roboto,sans-serif;max-width:520px;margin:0 auto;padding:24px;color:#14213D">
    <p style="font-size:20px;font-weight:800;margin:0 0 8px">${title}</p>
    <p style="font-size:16px;line-height:1.5;margin:0 0 20px;color:#5B6478">${body}</p>
    <a href="${link}" style="display:inline-block;background:#38BDF8;color:#14213D;font-weight:600;text-decoration:none;padding:14px 24px;border-radius:9999px">Open in KidRide</a>
    <p style="font-size:12px;color:#5B6478;margin-top:24px">You get these emails for your rides. Turn them off under Profile, Notification settings.</p>
  </div>`;

const sendEmail = async (to, title, body, link) => {
  if (!process.env.RESEND_API_KEY || !to) return false;
  try {
    const response = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: { Authorization: `Bearer ${process.env.RESEND_API_KEY}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ from: EMAIL_FROM, to: [to], subject: `KidRide: ${title}`, html: emailHtml(title, body, link), text: `${title}\n\n${body}\n\n${link}` }),
      signal: AbortSignal.timeout(8000)
    });
    if (!response.ok) { console.warn('Email not sent', response.status); return false; }
    return true;
  } catch (error) {
    console.warn('Email not sent', error?.message || error);
    return false;
  }
};

// Emails go out after the in-app rows and push, all at once, so a slow mail
// provider never holds up the ride response. Vercel freezes a function once it
// answers, so there the emails are still awaited (in parallel, time-limited).
const ADMIN_EVENTS = new Set(['sos', 'trip_code', 'off_route', 'stalled', 'overshoot', 'frequent_stops', 'gps_jump', 'rating_low', 'running_late']);

// Where tapping the alert takes each person.
const linkFor = (role, event, ride) => {
  if (role === 'admin') return event === 'rating_low' ? '/#/admin' : '/#/admin/rides';
  if (role === 'parent' && event === 'completed') return `/#/rides?rate=${ride.id}`;
  if (role === 'parent' && event.startsWith('payment_')) return '/#/rides';
  if (role === 'driver' && ['completed', 'cancelled', 'no_show', 'compliment'].includes(event)) return '/#/driver-dashboard';
  return `/#/tracking/${ride.id}`;
};
const EMAIL_STAYS_IN_REQUEST = !!process.env.VERCEL;

/**
 * Record (and email) what just happened on a ride. `event` defaults to the ride's
 * status; safety events pass the incident's `details`.
 */
const notifyRideEvent = async (ride, event = ride?.status, details = {}) => {
  if (!ride) return;
  const emails = [];
  const pushes = [];
  // The other families sharing this ride through a carpool; none for an ordinary ride.
  const sharing = SHARED_EVENTS.has(event) ? await memberIdsForRide(supabaseAdmin, ride) : [];
  try {
    const build = MESSAGES[event];
    if (build) {
      const context = await loadContext(ride, ADMIN_EVENTS.has(event), sharing);
      const stopDetails = details.stop ? { ...details, names: context.names(details.stop.childIds) } : details;
      const messages = build({ ride, details: stopDetails, child: context.child, driver: firstName(context.driver?.name) || 'Your driver' });
      const rows = [];
      for (const [role, message] of Object.entries(messages)) {
        if (!message) continue;
        for (const recipient of [context[role]].flat()) {
          if (!recipient) continue;
          rows.push({ user_id: recipient.id, ride_id: ride.id, kind: event, title: message.title.slice(0, 120), body: message.body.slice(0, 400) });
          const path = linkFor(role, event, ride);
          const link = `${FRONTEND_URL}${path}`;
          pushes.push({ userId: recipient.id, title: message.title, body: message.body, url: path, kind: event, rideId: ride.id });
          if (recipient.notify_email !== false) emails.push({ userId: recipient.id, to: recipient.email, link, ...message });
        }
      }
      if (rows.length) {
        const { error } = await supabaseAdmin.from('notifications').insert(rows);
        if (error) console.warn('Notification not saved', error.message);
      }
    }
  } catch (error) {
    console.warn('Notification failed; ride update saved', error?.message || error);
  }
  // Browser push carries the same words as the inbox, for every event.
  await sendWebPush(pushes);
  // Phone-app (Expo) push says "Trip status: ..." so it only goes out for status changes.
  if (event === ride.status) await notifyRide(ride, sharing);
  const sending = Promise.all(emails.map(async ({ userId, to, title, body, link }) => {
    if (!(await sendEmail(to, title, body, link))) return;
    const { error } = await supabaseAdmin.from('notifications').update({ email_sent_at: new Date().toISOString() })
      .eq('user_id', userId).eq('ride_id', ride.id).eq('kind', event).is('email_sent_at', null);
    if (error) console.warn('Email time not saved', error.message);
  })).catch((error) => console.warn('Email failed', error?.message || error));
  if (EMAIL_STAYS_IN_REQUEST) await sending;
};

module.exports = { notifyRideEvent, sendEmail, FRONTEND_URL };
