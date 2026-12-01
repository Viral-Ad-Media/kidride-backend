const express = require('express');
const { protect } = require('../middleware/authMiddleware');
const { createRateLimiter, parsePositiveInt } = require('../middleware/rateLimitMiddleware');
const { supabaseAdmin } = require('../config/supabase');
const {
  rideSelect,
  fetchRideRowById,
  fetchRideRows,
  formatRide,
  formatRideFor,
  updateRideRow
} = require('../lib/repository');

const { isSamePlace, SAME_PLACE_MESSAGE, isApprovedDriver, ACTIVE_STATUSES, redactOffer, generateTripCode, generateSafeWord, validateCoordinates, parsePlaceCoords } = require('../lib/security');
const { notifyRideEvent } = require('../lib/notifications');
const { sendError } = require('../lib/http');
const { fetchRatingSummaries, fetchFamilyRatingSummaries } = require('../lib/ratings');
const { DRIVER_TAGS, FAMILY_TAGS, tagLabel, parseRating, ratingWindowOpen, needsReview, schemaMissing } = require('../lib/ratingRules');
const dispatch = require('../lib/dispatch');
const scheduling = require('../lib/scheduling');
const { loadPricing } = require('../lib/pricingSettings');
const { cancellationFee } = require('../lib/pricing');
const { quoteAllServices, verifyQuote } = require('../lib/fareQuotes');
const subscriptions = require('../lib/subscriptions');
const { MAX_CHILDREN_PER_RIDE } = require('../lib/pricing');
const { timingSafeEqual } = require('node:crypto');
const { loadSafety } = require('../lib/safetySettings');
const { DEFAULT_SAFETY, normalizeSafety, tripCodeMatches, evaluatePosition, noShowTerms } = require('../lib/safety');
const { generateForParent, generateAll } = require('../lib/seriesGenerator');
const { recordIncident, listIncidents, resolveIncidents } = require('../lib/incidents');
const driverChecks = require('../lib/driverChecks');
const { trafficFactor } = require('../lib/routeMetrics');
const payments = require('../lib/payments');
const stopsLib = require('../lib/stops');
const { driverPhotoUrl } = require('../lib/driverPhoto');
const rideChat = require('../lib/rideChat');
const carpools = require('../lib/carpools');
const promotions = require('../lib/promotions');

// Dispatch failures must never break booking, offers or tracking.
const safely = async (work, label) => { try { return await work(); } catch (error) { console.error(label, error); return undefined; } };
const router = express.Router();

// Safety checks fall back to the default thresholds if settings cannot load.
const safetySettings = async () => (await safely(loadSafety, 'Safety settings failed')) || normalizeSafety(DEFAULT_SAFETY);
// Parent and driver each get their own view of a ride (the driver never sees the trip code).
const emitRideUpdate = (req, ride, event = 'ride_status_updated') => {
  const io = req.app.get('io');
  if (!io) return;
  io.to(ride.parent_id).emit(event, formatRide(ride));
  if (ride.driver_id) io.to(ride.driver_id).emit(event, formatRideFor({ id: ride.driver_id, role: 'driver' }, ride));
};

const TERMINAL_STATUSES = new Set(['completed', 'cancelled']);
// The chat of a ride that has ended closes for the parent and the driver; a compressed copy is kept for safety.
const closeChat = (ride) => (TERMINAL_STATUSES.has(ride.status) ? safely(() => rideChat.archiveRideChat(supabaseAdmin, ride), 'Chat archive failed') : undefined);
const OPEN_REQUEST_STATUSES = ['requested', 'searching_driver'];
const UPCOMING_STATUSES = [
  'requested',
  'searching_driver',
  'driver_assigned',
  'driver_arrived_at_pickup'
];
const DRIVER_STATUS_TRANSITIONS = {
  driver_assigned: ['driver_arrived_at_pickup', 'cancelled'],
  driver_arrived_at_pickup: ['child_picked_up', 'cancelled'],
  child_picked_up: ['completed']
};
const VALID_RIDE_STATUSES = [
  'requested',
  'searching_driver',
  'driver_assigned',
  'driver_arrived_at_pickup',
  'child_picked_up',
  'completed',
  'cancelled'
];
const VALID_SERVICE_TYPES = [
  'pickup_only',
  'dropoff_only',
  'pickup_and_dropoff',
  'stay_with_child_and_dropoff'
];
const rideRequestRateLimitWindowMs = parsePositiveInt(process.env.RIDE_REQUEST_RATE_LIMIT_WINDOW_MS, 60 * 1000);
const rideRequestRateLimitMaxRequests = parsePositiveInt(process.env.RIDE_REQUEST_RATE_LIMIT_MAX_REQUESTS, 10);
const rideRequestLimiter = createRateLimiter({
  windowMs: rideRequestRateLimitWindowMs,
  max: rideRequestRateLimitMaxRequests,
  message: 'Too many ride requests. Please wait and try again.',
  keyPrefix: 'ride-request',
  keyGenerator: (req) => (req.user && req.user._id ? `user:${req.user._id}` : null)
});


const MAX_OPEN_RIDE_FETCH = 100;

// childIds (several children in one car) or the older single childId. Returns
// distinct ids, first child first, or null when the list is malformed.
const requestedChildIds = (body) => {
  const raw = Array.isArray(body.childIds) ? body.childIds : [body.childId || body.child];
  if (!raw.length || raw.length > MAX_CHILDREN_PER_RIDE || raw.some((id) => typeof id !== 'string' || !id)) return null;
  const ids = [...new Set(raw)];
  return ids.length === raw.length ? ids : null;
};

const normalizeRideRequestPayload = (body) => {
  if (body.serviceType && !VALID_SERVICE_TYPES.includes(body.serviceType)) return { error: 'Invalid service type' };
  const childIds = requestedChildIds(body);
  const child = childIds?.[0];
  const pickupLocation = body.pickupLocation || body.pickup;
  const dropoffLocation = body.dropoffLocation || body.dropoff;
  const pickupTime = body.pickupTime ? new Date(body.pickupTime) : undefined;

  if (typeof child !== 'string' || typeof pickupLocation !== 'string' || !pickupLocation.trim() || typeof dropoffLocation !== 'string' || !dropoffLocation.trim()) {
    return { error: `childIds (1 to ${MAX_CHILDREN_PER_RIDE} different children), pickup/pickupLocation, and dropoff/dropoffLocation are required` };
  }
  if (pickupTime && Number.isNaN(pickupTime.getTime())) {
    return { error: 'pickupTime must be a valid date' };
  }
  const scheduled = body.scheduled === true;
  if (scheduled) {
    const timeError = scheduling.validateScheduledTime(pickupTime);
    if (timeError) return { error: timeError };
  }
  if (body.serviceType && !VALID_SERVICE_TYPES.includes(body.serviceType)) {
    return { error: `serviceType must be one of: ${VALID_SERVICE_TYPES.join(', ')}` };
  }

  if (isSamePlace(pickupLocation, dropoffLocation, parsePlaceCoords(body.pickupCoords), parsePlaceCoords(body.dropoffCoords))) return { error: SAME_PLACE_MESSAGE };
  const parsedStops = stopsLib.parseStops(body.stops, { childIds });
  if (parsedStops.error) return { error: parsedStops.error };
  if (parsedStops.stops.length && stopsLib.routeHasRepeat({ address: pickupLocation, coords: parsePlaceCoords(body.pickupCoords) }, parsedStops.stops, { address: dropoffLocation, coords: parsePlaceCoords(body.dropoffCoords) })) {
    return { error: stopsLib.STOP_SAME_PLACE_MESSAGE };
  }
  if (parsedStops.stops.length && !stopsLib.ridesHaveStops()) return { error: stopsLib.UNAVAILABLE_MESSAGE, status: 503 };

  return {
    stops: parsedStops.stops,
    child: String(child),
    childIds,
    pickupLocation: String(pickupLocation).trim(),
    dropoffLocation: String(dropoffLocation).trim(),
    pickupTime,
    scheduled,
    serviceType: body.serviceType || 'pickup_only',
    stayMinutes: Number.isInteger(body.stayMinutes) ? body.stayMinutes : 0,
    pickupCoords: parsePlaceCoords(body.pickupCoords),
    dropoffCoords: parsePlaceCoords(body.dropoffCoords)
  };
};

const canAccessRide = (user, ride) => {
  if (user.role === 'admin') {
    return true;
  }

  return ride.parent_id === (user.familyId || user.id) || ride.driver_id === user.id;
};

const orFilterForUser = (userId) => `parent_id.eq.${userId},driver_id.eq.${userId}`;

const fetchDeclinedRideIdsByDriver = async (driverId) => {
  const { data, error } = await supabaseAdmin
    .from('ride_declines')
    .select('ride_id')
    .eq('driver_id', driverId);

  if (error) {
    throw error;
  }

  return new Set((data || []).map((row) => row.ride_id));
};

router.post('/request', protect, rideRequestLimiter, async (req, res) => {
  try {
    if (req.user.role !== 'parent') return res.status(403).json({ message: 'Only parents can request rides' });
    const promoCode = typeof req.body.promoCode === 'string' ? req.body.promoCode : undefined;
    // The ride of a carpool: its organiser books one ride for every family in it. Who
    // rides and where is taken from the carpool, never from the request, so a family's
    // children can only be put in a car their own parent signed them up for.
    let pooled = null;
    if (req.body.carpoolId !== undefined && req.body.carpoolId !== null) {
      pooled = await carpools.prepareBooking(supabaseAdmin, req.user, req.body.carpoolId, { scheduled: req.body.scheduled === true });
      req.body = {
        quoteToken: req.body.quoteToken,
        childIds: pooled.childIds,
        pickupLocation: pooled.trip.pickupLocation,
        dropoffLocation: pooled.trip.dropoffLocation,
        pickupCoords: pooled.trip.pickupCoords,
        dropoffCoords: pooled.trip.dropoffCoords,
        pickupTime: pooled.trip.pickupTime || new Date().toISOString(),
        scheduled: pooled.trip.scheduled,
        serviceType: 'pickup_only',
        stayMinutes: 0
      };
    }
    const ownChildIds = new Set(pooled ? pooled.childIds : (req.user.children || []).map((child) => child.id));
    const childIds = requestedChildIds(req.body);
    if (childIds && !childIds.every((id) => ownChildIds.has(id))) return res.status(403).json({ message: 'Select children from your account' });
    const normalized = normalizeRideRequestPayload(req.body);
    if (normalized.error) {
      return res.status(normalized.status || 400).json({ message: normalized.error });
    }

    const quotedFare = verifyQuote(req.body.quoteToken, req.user.id, {
      serviceType: normalized.serviceType,
      pickupCoords: normalized.pickupCoords,
      dropoffCoords: normalized.dropoffCoords,
      pickupAddress: normalized.pickupLocation,
      dropoffAddress: normalized.dropoffLocation,
      scheduledAt: normalized.scheduled ? normalized.pickupTime.toISOString() : null,
      stayMinutes: normalized.stayMinutes,
      childCount: normalized.childIds.length,
      stops: normalized.stops
    });
    if (!quotedFare) return res.status(409).json({ message: 'Fare changed or quote missing. Get a current quote before booking.' });
    // Monthly plan discount, re-checked against this week's cap now.
    const planned = await subscriptions.priceForParent((req.user.familyId || req.user.id), quotedFare, normalized.pickupTime || new Date(), (await loadPricing()).timezone);
    // A promo code or seasonal offer, re-checked now. A ride gets one discount: whichever is larger.
    const promo = await promotions.priceForParent(supabaseAdmin, (req.user.familyId || req.user.id), quotedFare, { code: promoCode, planDiscount: planned.discount });
    const fare = promo.fare || planned.fare;
    const discount = promo.fare ? 0 : planned.discount;
    await payments.requireCard((req.user.familyId || req.user.id));
    if (normalized.scheduled) {
      const { count, error: countError } = await supabaseAdmin.from('rides').select('id', { count: 'exact', head: true })
        .eq('parent_id', (req.user.familyId || req.user.id)).eq('is_scheduled', true).is('series_id', null).in('status', scheduling.NOT_STARTED_STATUSES);
      if (countError) throw countError;
      if (count >= scheduling.MAX_SCHEDULED_PER_PARENT) return res.status(409).json({ message: `You can have up to ${scheduling.MAX_SCHEDULED_PER_PARENT} upcoming rides. Cancel one to book another.` });
    }
    const { data, error } = await supabaseAdmin
      .from('rides')
      .insert({
        parent_id: (req.user.familyId || req.user.id),
        child_id: normalized.child,
        child_ids: normalized.childIds,
        pickup_location: normalized.pickupLocation,
        dropoff_location: normalized.dropoffLocation,
        pickup_time: normalized.pickupTime ? normalized.pickupTime.toISOString() : null,
        status: 'searching_driver',
        price: fare.total,
        currency: fare.currency,
        driver_earnings: fare.driverEarnings,
        fare_breakdown: { lines: fare.lines, miles: fare.miles, minutes: fare.minutes, stayMinutes: fare.stayMinutes, stopCount: fare.stopCount || 0, distanceSource: fare.distanceSource },
        ...(discount > 0 ? { subscription_discount: discount } : {}),
        ...(normalized.stops.length ? { stops: stopsLib.freshStops(normalized.stops) } : {}),
        trip_code: generateTripCode(),
        safe_word: generateSafeWord(),
        service_type: normalized.serviceType,
        pickup_coords: normalized.pickupCoords,
        dropoff_coords: normalized.dropoffCoords,
        // With a known pickup point the ride goes to the nearest drivers first.
        // A ride for later waits (held) until its dispatch window opens.
        dispatch_state: normalized.pickupCoords && !normalized.scheduled ? 'targeted' : 'open',
        ...(normalized.scheduled ? { is_scheduled: true } : {})
      })
      .select('id')
      .single();

    if (error?.code === '23505') {
      // Until the old one-ride-per-parent index is removed, any unfinished ride blocks a new booking.
      return res.status(409).json({ message: normalized.scheduled
        ? 'Finish or cancel your current ride before scheduling another one.'
        : 'You already have a ride in progress. Finish or cancel it before booking another ride now.' });
    }
    if (error) {
      throw error;
    }

    if (promo.promotion) await safely(() => promotions.recordRedemption(supabaseAdmin, promo.promotion, (req.user.familyId || req.user.id), data.id, promo.discount), 'Promotion use not recorded');
    // From here the carpool is closed to changes, and its other families hear about the ride.
    if (pooled) await safely(() => carpools.markBooked(supabaseAdmin, pooled.carpool.id, data.id), 'Carpool not linked to its ride');
    let createdRide = await fetchRideRowById(data.id);
    if (createdRide.dispatch_state === 'targeted') {
      await safely(() => dispatch.advanceDispatch(createdRide), 'Dispatch failed to start');
      createdRide = await fetchRideRowById(data.id);
    }
    await notifyRideEvent(createdRide, 'booked');
    const payload = formatRide(createdRide);
    const io = req.app.get('io');

    if (io) {
      io.to('drivers').emit('ride_available', redactOffer(payload));
    }

    return res.status(201).json(payload);
  } catch (error) {
    return sendError(res, error);
  }
});

router.get('/open', protect, async (req, res) => {
  try {
    if (!isApprovedDriver(req.user) && req.user.role !== 'admin') {
      return res.status(403).json({ message: 'Only drivers can view open ride requests' });
    }

    const requestedLimit = Number(req.query.limit) || 20;
    const limit = Math.max(1, Math.min(requestedLimit, 100));
    // Move nearest-driver offers along before deciding what this driver sees.
    await safely(() => dispatch.releaseDueScheduledRides(), 'Scheduled release failed');
    await safely(async () => {
      const { data: targeted, error: targetedError } = await supabaseAdmin.from('rides').select('id, status, driver_id, dispatch_state, pickup_coords')
        .eq('dispatch_state', 'targeted').in('status', OPEN_REQUEST_STATUSES).is('driver_id', null).limit(20);
      if (targetedError) throw targetedError;
      for (const ride of targeted || []) await dispatch.advanceDispatch(ride);
    }, 'Dispatch advance failed');
    const rides = await fetchRideRows(
      supabaseAdmin
        .from('rides')
        .select(rideSelect())
        .in('status', OPEN_REQUEST_STATUSES)
        .is('driver_id', null)
        .order('created_at', { ascending: false })
        .limit(MAX_OPEN_RIDE_FETCH)
    );

    if (req.user.role === 'admin') {
      return res.json(rides.slice(0, limit).map(formatRide));
    }

    const declinedRideIds = await fetchDeclinedRideIdsByDriver(req.user.id);
    const liveOffers = (await safely(() => dispatch.fetchLiveOffers(req.user.id), 'Offer lookup failed')) || new Map();
    // A targeted ride is only visible to the driver it is currently offered to;
    // their own offers come first, with the time left to accept.
    const visibleRides = rides
      .filter((ride) => !declinedRideIds.has(ride.id) && !scheduling.isHeld(ride))
      .filter((ride) => ride.dispatch_state !== 'targeted' || liveOffers.has(ride.id))
      .sort((a, b) => Number(liveOffers.has(b.id)) - Number(liveOffers.has(a.id)))
      .slice(0, limit)
      .map((ride) => ({ ...redactOffer(formatRide(ride)), offerExpiresAt: liveOffers.get(ride.id) || null }));

    return res.json(visibleRides);
  } catch (error) {
    return sendError(res, error);
  }
});

router.get('/active', protect, async (req, res) => {
  try {
    // Rides booked for later stay in the Upcoming lists until shortly before pickup.
    const activeQuery = async () => (await fetchRideRows(
      supabaseAdmin
        .from('rides')
        .select(rideSelect())
        .or(orFilterForUser(req.user.familyId || req.user.id))
        .neq('status', 'completed')
        .neq('status', 'cancelled')
        .order('updated_at', { ascending: false })
        .limit(12)
    )).filter((candidate) => scheduling.isCurrent(candidate));
    await safely(() => dispatch.releaseDueScheduledRides(), 'Scheduled release failed');
    let [ride] = await activeQuery();
    if (!ride) return res.json(null);

    // While a parent waits, keep dispatch moving and say how many drivers are near.
    let searchInfo;
    if ((req.user.familyId || req.user.id) === ride.parent_id && !ride.driver_id && OPEN_REQUEST_STATUSES.includes(ride.status)) {
      if (ride.dispatch_state === 'targeted') {
        await safely(() => dispatch.advanceDispatch(ride), 'Dispatch advance failed');
        [ride] = await activeQuery();
      }
      if (ride && ride.pickup_coords) {
        const nearby = await safely(() => dispatch.findNearbyDrivers(ride.pickup_coords), 'Nearby lookup failed');
        searchInfo = { nearbyDrivers: Array.isArray(nearby) ? nearby.length : null };
      }
    }
    if (!ride) return res.json(null);
    const payload = formatRideFor(req.user, ride);
    // The parent sees the face of the driver coming for their child, as in other ride apps.
    const wantsPhoto = (req.user.familyId || req.user.id) === ride.parent_id && ride.driver_id && payload.driver && typeof payload.driver === 'object' && !payload.driver.photoUrl;
    // Messages waiting in the ride's chat, for the badge on the Message button of both apps.
    const inChat = !!ride.driver_id && !!rideChat.chatRole(req.user, ride);
    const [photoUrl, chat] = await Promise.all([
      wantsPhoto ? safely(() => driverPhotoUrl(ride.driver_id), 'Driver photo failed') : null,
      inChat ? safely(() => rideChat.unreadSummary(supabaseAdmin, ride, req.user.id), 'Chat summary failed') : null
    ]);
    if (wantsPhoto) payload.driver.photoUrl = photoUrl || null;
    if (inChat) payload.chat = chat || { unread: 0, latest: null };
    return res.json(searchInfo ? { ...payload, dispatch: searchInfo } : payload);
  } catch (error) {
    return sendError(res, error);
  }
});

router.get('/', protect, async (req, res) => {
  try {
    const { scope = 'all' } = req.query;
    const requestedLimit = Number(req.query.limit) || 50;
    const limit = Math.max(1, Math.min(requestedLimit, 100));

    let query = supabaseAdmin
      .from('rides')
      .select(rideSelect())
      .order('created_at', { ascending: false })
      .limit(limit);

    if (req.user.role !== 'admin') {
      query = query.or(orFilterForUser(req.user.familyId || req.user.id));
    }

    if (scope === 'active') {
      query = query.neq('status', 'completed').neq('status', 'cancelled');
    } else if (scope === 'past') {
      query = query.in('status', Array.from(TERMINAL_STATUSES));
    } else if (scope === 'upcoming') {
      query = query.in('status', UPCOMING_STATUSES);
    }

    const rides = await fetchRideRows(query);
    const formatted = rides.map((ride) => formatRideFor(req.user, ride));
    // Each side sees which of their rides they have already rated (parents rate
    // drivers in ride_ratings, drivers rate families in family_ratings).
    if (['parent', 'driver'].includes(req.user.role) && formatted.length) {
      const table = req.user.role === 'parent' ? 'ride_ratings' : 'family_ratings';
      const ids = formatted.map((ride) => ride.id);
      let { data: ratings, error: ratingError } = await supabaseAdmin.from(table).select('ride_id, stars, tags, comment').in('ride_id', ids);
      if (schemaMissing(ratingError)) {
        ({ data: ratings, error: ratingError } = table === 'family_ratings'
          ? { data: [], error: null }
          : await supabaseAdmin.from(table).select('ride_id, stars, comment').in('ride_id', ids));
      }
      if (ratingError) throw ratingError;
      const byRide = new Map((ratings || []).map((row) => [row.ride_id, { stars: row.stars, tags: row.tags || [], comment: row.comment || null }]));
      for (const ride of formatted) {
        ride.rating = byRide.get(ride.id) || null;
        ride.canRate = !ride.rating && ride.status === 'completed' && ratingWindowOpen(rides.find((row) => row.id === ride.id));
      }
    }
    // Parents and admins see each ride's payment once payments are switched on.
    if (['parent', 'admin'].includes(req.user.role) && payments.enabled()) {
      const byRide = await payments.paymentsForRides(formatted.map((ride) => ride.id));
      for (const ride of formatted) ride.payment = byRide.get(ride.id) || null;
    }
    return res.json(formatted);
  } catch (error) {
    return sendError(res, error);
  }
});

// Upcoming rides booked for later: a parent's own (not yet started), or the
// ones a driver has accepted. Soonest first.
router.get('/scheduled', protect, async (req, res) => {
  try {
    if (req.user.role !== 'parent' && !isApprovedDriver(req.user)) return res.status(403).json({ message: 'Parent or approved driver account required' });
    if (req.user.role === 'parent') await safely(() => generateForParent((req.user.familyId || req.user.id)), 'Series generation failed');
    await safely(() => dispatch.releaseDueScheduledRides(), 'Scheduled release failed');
    // Room for one-off rides plus a week of every repeating booking.
    let query = supabaseAdmin.from('rides').select(rideSelect()).eq('is_scheduled', true)
      .order('pickup_time', { ascending: true }).limit(scheduling.MAX_SCHEDULED_PER_PARENT * 2 + 60);
    query = req.user.role === 'parent'
      ? query.eq('parent_id', (req.user.familyId || req.user.id)).in('status', scheduling.NOT_STARTED_STATUSES)
      : query.eq('driver_id', req.user.id).eq('status', 'driver_assigned');
    const rides = await fetchRideRows(query);
    return res.json(rides.map((ride) => (req.user.role === 'parent' ? formatRide(ride) : redactOffer(formatRide(ride)))));
  } catch (error) {
    return sendError(res, error);
  }
});

// Cron: releases due rides for later and moves offers along even when nobody
// is polling. Vercel Cron (or any scheduler) calls it with CRON_SECRET.
router.get('/scheduled/dispatch', async (req, res) => {
  const expected = `Bearer ${process.env.CRON_SECRET || ''}`;
  const actual = req.headers.authorization || '';
  if (!process.env.CRON_SECRET || actual.length !== expected.length || !timingSafeEqual(Buffer.from(actual), Buffer.from(expected))) return res.status(401).json({ message: 'Not authorized' });
  try {
    const generated = await safely(() => generateAll(), 'Series generation failed');
    const released = await dispatch.releaseDueScheduledRides();
    const { data: targeted, error } = await supabaseAdmin.from('rides').select('id, status, driver_id, dispatch_state, pickup_coords')
      .eq('dispatch_state', 'targeted').in('status', OPEN_REQUEST_STATUSES).is('driver_id', null).limit(50);
    if (error) throw error;
    for (const ride of targeted || []) await dispatch.advanceDispatch(ride);
    return res.json({ generated: generated || 0, released, advanced: (targeted || []).length });
  } catch (error) {
    return sendError(res, error, 'Scheduled dispatch failed');
  }
});

router.get('/summary', protect, async (req, res) => {
  if (req.user.role !== 'driver') return res.status(403).json({ message: 'Driver account required' });
  try {
    const { data, error } = await supabaseAdmin.rpc('driver_ride_summary', { p_driver: req.user.id });
    if (error) throw error;
    const row = Array.isArray(data) ? data[0] : data;
    return res.json({ completedCount: Number(row?.completed_count) || 0, totalEarnings: Number(row?.total_earnings) || 0 });
  } catch (error) { return sendError(res, error, 'Unable to load ride summary'); }
});

// Fares for every service type over the chosen route, each with a signed quote
// token that /request accepts for the same trip.
router.post('/quotes', protect, async (req, res) => {
  if (req.user.role !== 'parent') return res.status(403).json({ message: 'Only parents can obtain quotes' });
  const pickupCoords = parsePlaceCoords(req.body.pickupCoords);
  const dropoffCoords = parsePlaceCoords(req.body.dropoffCoords);
  const pickupAddress = typeof req.body.pickup === 'string' ? req.body.pickup.trim() : '';
  const dropoffAddress = typeof req.body.dropoff === 'string' ? req.body.dropoff.trim() : '';
  if (!pickupAddress || !dropoffAddress) return res.status(400).json({ message: 'Enter the pickup and drop-off first.' });
  if (isSamePlace(pickupAddress, dropoffAddress, pickupCoords, dropoffCoords)) return res.status(400).json({ message: SAME_PLACE_MESSAGE });
  let scheduledAt = null;
  if (req.body.scheduled === true) {
    const pickupTime = new Date(req.body.pickupTime);
    const timeError = scheduling.validateScheduledTime(pickupTime);
    if (timeError) return res.status(400).json({ message: timeError });
    scheduledAt = pickupTime.toISOString();
  }
  const stayMinutes = req.body.stayMinutes === undefined ? 60 : req.body.stayMinutes;
  if (!Number.isInteger(stayMinutes) || stayMinutes < 0) return res.status(400).json({ message: 'Stay time must be whole minutes' });
  const childCount = req.body.childCount === undefined ? 1 : req.body.childCount;
  if (!Number.isInteger(childCount) || childCount < 1 || childCount > MAX_CHILDREN_PER_RIDE) return res.status(400).json({ message: `Choose 1 to ${MAX_CHILDREN_PER_RIDE} children` });
  const { stops, error: stopsError } = stopsLib.parseStops(req.body.stops);
  if (stopsError) return res.status(400).json({ message: stopsError });
  if (stops.length && stopsLib.routeHasRepeat({ address: pickupAddress, coords: pickupCoords }, stops, { address: dropoffAddress, coords: dropoffCoords })) return res.status(400).json({ message: stopsLib.STOP_SAME_PLACE_MESSAGE });
  if (stops.length && !stopsLib.ridesHaveStops()) return res.status(503).json({ message: stopsLib.UNAVAILABLE_MESSAGE });
  try {
    const pricing = await loadPricing();
    const result = await quoteAllServices(pricing, req.user.id, { pickupCoords, dropoffCoords, pickupAddress, dropoffAddress, scheduledAt, stayMinutes, childCount, stops });
    const withPlan = await subscriptions.decorateQuotes((req.user.familyId || req.user.id), result, scheduledAt ? new Date(scheduledAt) : new Date(), pricing.timezone);
    // A promo code the parent typed, or a seasonal offer open to them: shown where it beats the plan discount.
    return res.json(await promotions.decorateQuotes(supabaseAdmin, (req.user.familyId || req.user.id), result, withPlan, { code: typeof req.body.promoCode === 'string' ? req.body.promoCode : undefined }));
  }
  catch (error) { return sendError(res, error, 'Unable to price this trip'); }
});

router.put('/:id/location', protect, async (req, res) => {
  try {
    if (!isApprovedDriver(req.user)) return res.status(403).json({ message: 'Approved driver required' });
    if (!validateCoordinates(req.body)) return res.status(400).json({ message: 'Invalid coordinates' });
    const ride = await fetchRideRowById(req.params.id);
    if (!ride || ride.driver_id !== req.user.id) return res.status(403).json({ message: 'Assigned driver required' });
    if (!ACTIVE_STATUSES.includes(ride.status)) return res.status(409).json({ message: 'Ride is not active' });
    const driver_location = { latitude: req.body.latitude, longitude: req.body.longitude, accuracy: req.body.accuracy ?? null, heading: req.body.heading ?? null, speed: req.body.speed ?? null, recordedAt: new Date().toISOString() };
    // With the child onboard, watch for the car leaving the route or stopping. Fixes
    // vaguer than 200 m are skipped so poor GPS does not raise false alarms.
    const position = { lat: req.body.latitude, lng: req.body.longitude };
    // Traffic on the way to the drop-off, measured once per trip, so stops in known congestion are allowed.
    if (ride.status === 'child_picked_up' && ride.dropoff_coords && !(ride.monitor && 'trafficFactor' in ride.monitor)) {
      ride.monitor = { ...(ride.monitor || {}), trafficFactor: (await safely(() => trafficFactor(position, ride.dropoff_coords), 'Traffic lookup failed')) || 1 };
    }
    const watch = ride.status === 'child_picked_up' && !(req.body.accuracy > 200)
      ? await safely(async () => evaluatePosition(await safetySettings(), ride, position), 'Route watch failed')
      : null;
    const updated = await updateRideRow(ride.id, { driver_location, ...(watch ? { monitor: watch.monitor } : {}) }, ride.status, req.user.id);
    for (const alert of watch?.alerts || []) {
      // Running late is news for the parent, not a safety incident or a re-verification.
      if (alert.kind === 'running_late') { await safely(() => notifyRideEvent(updated, 'running_late', alert.details), 'Late alert failed'); continue; }
      await safely(() => recordIncident(updated, alert.kind, { location: driver_location, details: alert.details }), 'Route alert failed');
      // Unusual driving can require the driver to verify again before the next ride.
      await safely(() => driverChecks.flag(req.user.id, alert.kind, { rideId: ride.id, details: alert.details }), 'Re-verification flag failed');
    }
    return res.json(driver_location);
  } catch (error) { return sendError(res, error); }
});

router.get('/:id', protect, async (req, res) => {
  try {
    const ride = await fetchRideRowById(req.params.id);
    if (!ride) {
      return res.status(404).json({ message: 'Ride not found' });
    }
    if (!canAccessRide(req.user, ride)) {
      return res.status(403).json({ message: 'Not authorized to access this ride' });
    }
    return res.json(formatRideFor(req.user, ride));
  } catch (error) {
    return sendError(res, error);
  }
});

// The parent moves a ride booked for later, until it is offered to drivers.
router.put('/:id/schedule', protect, async (req, res) => {
  try {
    const ride = await fetchRideRowById(req.params.id);
    if (!ride || ride.parent_id !== (req.user.familyId || req.user.id)) return res.status(404).json({ message: 'Ride not found' });
    if (!ride.is_scheduled) return res.status(409).json({ message: 'Only rides booked for later can be rescheduled' });
    if (!scheduling.isHeld(ride)) return res.status(409).json({ message: 'Drivers are already being contacted for this ride, so its time can no longer be changed. Cancel it and book again instead.' });
    const pickupTime = new Date(req.body.pickupTime);
    const timeError = scheduling.validateScheduledTime(pickupTime);
    if (timeError) return res.status(400).json({ message: timeError });
    // Only while still held: a release in the meantime wins.
    const { data, error } = await supabaseAdmin.from('rides')
      .update({ pickup_time: pickupTime.toISOString(), updated_at: new Date().toISOString() })
      .eq('id', ride.id).eq('status', ride.status).is('dispatch_released_at', null)
      .select(rideSelect()).maybeSingle();
    if (error) throw error;
    if (!data) return res.status(409).json({ message: 'Drivers are already being contacted for this ride, so its time can no longer be changed.' });
    return res.json(formatRide(data));
  } catch (error) {
    return sendError(res, error);
  }
});

router.put('/:id/accept', protect, async (req, res) => {
  try {
    if (!isApprovedDriver(req.user) && req.user.role !== 'admin') {
      return res.status(403).json({ message: 'Only drivers can accept rides' });
    }

    const existingRide = await fetchRideRowById(req.params.id);
    if (!existingRide) {
      return res.status(404).json({ message: 'Ride not found' });
    }
    if (TERMINAL_STATUSES.has(existingRide.status)) {
      return res.status(409).json({ message: 'This ride is no longer available' });
    }

    if (existingRide.status === 'driver_assigned' && existingRide.driver_id === req.user.id) {
      return res.json(formatRideFor(req.user, existingRide));
    }

    if (!OPEN_REQUEST_STATUSES.includes(existingRide.status) && existingRide.status !== 'driver_assigned') {
      return res.status(409).json({ message: `Ride cannot be accepted from status ${existingRide.status}` });
    }
    if (existingRide.driver_id && existingRide.driver_id !== req.user.id) {
      return res.status(409).json({ message: 'Ride already accepted by another driver' });
    }
    if (req.user.role !== 'admin' && await driverChecks.isBlocked(req.user.id)) {
      return res.status(403).json({ message: 'Complete your verification checks before taking new rides.', code: 'verification_required' });
    }
    if (req.user.role !== 'admin' && scheduling.isHeld(existingRide)) {
      return res.status(409).json({ message: 'This ride is booked for later and is not open to drivers yet.' });
    }
    if (req.user.role !== 'admin' && existingRide.dispatch_state === 'targeted') {
      const liveOffers = await dispatch.fetchLiveOffers(req.user.id);
      if (!liveOffers.has(existingRide.id)) return res.status(409).json({ message: 'This ride is being offered to a closer driver right now.' });
    }

    const { data, error } = await supabaseAdmin
      .from('rides')
      .update({
        driver_id: req.user.id,
        status: 'driver_assigned',
        updated_at: new Date().toISOString()
      })
      .eq('id', req.params.id)
      .is('driver_id', null)
      .in('status', OPEN_REQUEST_STATUSES)
      .select(rideSelect())
      .maybeSingle();

    if (error) {
      throw error;
    }

    if (!data) {
      const latestRide = await fetchRideRowById(req.params.id);
      if (!latestRide) {
        return res.status(404).json({ message: 'Ride not found' });
      }
      if (latestRide.driver_id && latestRide.driver_id !== req.user.id) {
        return res.status(409).json({ message: 'Ride already accepted by another driver' });
      }
      if (TERMINAL_STATUSES.has(latestRide.status)) {
        return res.status(409).json({ message: 'This ride is no longer available' });
      }
      return res.status(409).json({ message: `Ride cannot be accepted from status ${latestRide.status}` });
    }

    const payload = formatRide(data);
    await safely(() => dispatch.setOfferStatus(data.id, req.user.id, 'accepted'), 'Offer update failed');
    // Hold the fare on the parent's card. A failed hold never undoes the booking; the parent is asked to fix their card.
    await safely(() => payments.authorizeRide(data), 'Payment hold failed');
    const io = req.app.get('io');
    if (io) {
      io.to(data.parent_id).emit('ride_accepted', payload);
    }

    await notifyRideEvent(data);
    return res.json(formatRideFor(req.user, data));
  } catch (error) {
    return sendError(res, error);
  }
});

router.put('/:id/decline', protect, async (req, res) => {
  try {
    if (!isApprovedDriver(req.user)) {
      return res.status(403).json({ message: 'Only drivers can decline rides' });
    }

    const ride = await fetchRideRowById(req.params.id);
    if (!ride) {
      return res.status(404).json({ message: 'Ride not found' });
    }
    if (TERMINAL_STATUSES.has(ride.status)) {
      return res.status(409).json({ message: 'This ride is no longer available' });
    }
    if (!OPEN_REQUEST_STATUSES.includes(ride.status)) {
      return res.status(409).json({ message: `Ride cannot be declined from status ${ride.status}` });
    }
    if (ride.driver_id) {
      return res.status(409).json({ message: 'Ride has already been assigned' });
    }

    const { error } = await supabaseAdmin
      .from('ride_declines')
      .upsert({
        ride_id: req.params.id,
        driver_id: req.user.id
      }, {
        onConflict: 'ride_id,driver_id',
        ignoreDuplicates: true
      });

    if (error) {
      throw error;
    }

    // Pass a targeted ride straight to the next nearest driver.
    await safely(async () => {
      await dispatch.setOfferStatus(ride.id, req.user.id, 'declined');
      await dispatch.advanceDispatch(ride);
    }, 'Dispatch advance after decline failed');

    return res.json({ message: 'Ride declined' });
  } catch (error) {
    return sendError(res, error);
  }
});

router.put('/:id/status', protect, async (req, res) => {
  try {
    const { status } = req.body;
    if (!status) {
      return res.status(400).json({ message: 'status is required' });
    }
    if (!VALID_RIDE_STATUSES.includes(status)) {
      return res.status(400).json({
        message: `status must be one of: ${VALID_RIDE_STATUSES.join(', ')}`
      });
    }

    const ride = await fetchRideRowById(req.params.id);
    if (!ride) {
      return res.status(404).json({ message: 'Ride not found' });
    }

    const expectedStatus = ride.status;
    const extraUpdates = {};
    if (req.user.role === 'admin') {
      if (TERMINAL_STATUSES.has(ride.status)) return res.status(409).json({ message: 'Terminal rides cannot be reopened' });
      ride.status = status;
    } else if (req.user.role === 'driver') {
      if (!ride.driver_id || ride.driver_id !== req.user.id) {
        return res.status(403).json({ message: 'Only the assigned driver can update ride status' });
      }
      if (!isApprovedDriver(req.user)) {
        return res.status(403).json({ message: 'Approved driver required' });
      }
      const allowedNextStatuses = DRIVER_STATUS_TRANSITIONS[ride.status] || [];
      if (!allowedNextStatuses.includes(status)) {
        return res.status(409).json({
          message: `Invalid status transition from ${ride.status} to ${status}`
        });
      }
      // Every extra stop is done before the ride can finish at the drop-off.
      if (status === 'completed' && stopsLib.pendingStops(ride.stops)) {
        const next = stopsLib.nextStopIndex(ride.stops);
        return res.status(409).json({ message: `Finish stop ${next + 1} (${ride.stops[next].address}) before completing the ride.` });
      }
      // The child only gets in once the driver has entered the parent's trip code.
      if (status === 'child_picked_up' && !ride.trip_code_verified_at) {
        const failure = await checkTripCode(ride, req.body.tripCode, req.user);
        if (failure) return res.status(failure.status).json(failure.body);
        extraUpdates.trip_code_verified_at = new Date().toISOString();
      }
      ride.status = status;
    } else {
      return res.status(403).json({ message: 'Only drivers can update ride status' });
    }

    let updatedRide;
    try {
      if (ride.status === 'driver_arrived_at_pickup' && expectedStatus !== ride.status) extraUpdates.arrived_at = new Date().toISOString();
      updatedRide = await updateRideRow(req.params.id, { status: ride.status, ...extraUpdates, ...(TERMINAL_STATUSES.has(ride.status) ? { driver_location: null } : {}) }, expectedStatus, req.user.role === 'driver' ? req.user.id : undefined);
    } catch (updateError) {
      // Starting a ride booked for later while another trip is still under way.
      if (updateError?.code === '23505') return res.status(409).json({ message: 'Finish your current trip before starting this one.' });
      throw updateError;
    }
    if (updatedRide.status === 'completed') await safely(() => payments.settleRide(updatedRide, { amount: Number(updatedRide.price), driverAmount: updatedRide.driver_earnings == null ? Number(updatedRide.price) : Number(updatedRide.driver_earnings), purpose: 'ride_fare' }), 'Ride payment failed');
    if (updatedRide.status === 'cancelled') await settleCancellation(updatedRide);
    await notifyRideEvent(updatedRide);
    await closeChat(updatedRide);
    emitRideUpdate(req, updatedRide);
    return res.json(formatRideFor(req.user, updatedRide));
  } catch (error) {
    return sendError(res, error);
  }
});

// A cancelled ride releases its card hold, or charges only the cancellation or
// no-show fee. A driver who was assigned gets their usual share of that fee.
const settleCancellation = async (ride) => {
  if (!payments.enabled()) return;
  const fee = Number(ride.cancellation_fee) || 0;
  const share = fee > 0 && ride.driver_id ? ((await safely(loadPricing, 'Pricing failed'))?.driverShare ?? 0.8) : 0;
  await safely(() => payments.settleRide(ride, { amount: fee, driverAmount: fee * share, purpose: ride.cancel_reason === 'no_show' ? 'no_show_fee' : 'cancellation_fee' }), 'Cancellation payment failed');
};

// The driver arrives at, then finishes, each extra stop in order: { action: 'arrive' | 'complete' }.
router.put('/:id/stops/:index', protect, async (req, res) => {
  try {
    if (!isApprovedDriver(req.user)) return res.status(403).json({ message: 'Approved driver required' });
    const ride = await fetchRideRowById(req.params.id);
    if (!ride || ride.driver_id !== req.user.id) return res.status(403).json({ message: 'Only the assigned driver can update stops' });
    const result = stopsLib.advanceStop(ride, Number(req.params.index), req.body.action);
    if (result.error) return res.status(result.status).json({ message: result.error });
    // Only the assigned driver writes stops, and only while the children are in the car.
    const data = await updateRideRow(ride.id, { stops: result.stops }, ride.status, req.user.id);
    await notifyRideEvent(data, result.stop.status === 'done' ? 'stop_completed' : 'stop_arrived', { stop: result.stop, total: result.stops.length });
    emitRideUpdate(req, data);
    return res.json(formatRideFor(req.user, data));
  } catch (error) {
    return sendError(res, error, 'Unable to update this stop');
  }
});

const LOCKED_MESSAGE = 'Too many wrong trip codes. This pickup is locked and KidRide support will contact the parent. Do not let the child get in.';
// Returns null when the entered code matches, else the response to send. Every
// wrong code is counted, recorded as an incident and sent to the parent and admins.
const checkTripCode = async (ride, entered, user) => {
  const max = (await safetySettings()).tripCodeMaxAttempts;
  const attempts = Number(ride.trip_code_attempts) || 0;
  if (attempts >= max) return { status: 423, body: { message: LOCKED_MESSAGE, locked: true, attemptsLeft: 0 } };
  const code = typeof entered === 'number' ? String(entered) : typeof entered === 'string' ? entered.trim() : '';
  if (!code) return { status: 400, body: { message: 'Enter the 4-digit trip code the parent gives you.', attemptsLeft: max - attempts } };
  if (tripCodeMatches(code, ride.trip_code)) return null;
  const attempt = attempts + 1;
  const { data, error } = await supabaseAdmin.from('rides').update({ trip_code_attempts: attempt })
    .eq('id', ride.id).eq('trip_code_attempts', attempts).select(rideSelect()).maybeSingle();
  if (error) throw error;
  if (!data) return { status: 409, body: { message: 'Ride changed. Enter the code again.' } };
  const locked = attempt >= max;
  await safely(() => recordIncident(data, 'trip_code', { userId: user.id, role: 'driver', location: data.driver_location || null, details: { attempt, maxAttempts: max, locked } }), 'Trip code incident failed');
  if (locked) await safely(() => driverChecks.flag(user.id, 'trip_code_locked', { rideId: data.id, details: { attempt } }), 'Re-verification flag failed');
  const left = max - attempt;
  return { status: locked ? 423 : 422, body: { message: locked ? LOCKED_MESSAGE : `That code does not match. Ask for the 4-digit trip code. ${left} ${left === 1 ? 'try' : 'tries'} left.`, locked, attemptsLeft: left } };
};

// Pricing outages never block a cancellation; the fee is then waived.
const parentCancellationFee = async (ride, byParent) => {
  if (!byParent) return 0;
  return (await safely(async () => cancellationFee(await loadPricing(), {
    total: Number(ride.price),
    createdAt: ride.created_at,
    pickupTime: ride.pickup_time || ride.created_at,
    isScheduled: !!ride.is_scheduled,
    driverAssigned: !!ride.driver_id
  }), 'Cancellation fee failed')) || 0;
};

// What cancelling now would cost the parent, shown before they confirm.
router.get('/:id/cancellation-fee', protect, async (req, res) => {
  try {
    const ride = await fetchRideRowById(req.params.id);
    if (!ride || ride.parent_id !== (req.user.familyId || req.user.id)) return res.status(404).json({ message: 'Ride not found' });
    return res.json({ fee: await parentCancellationFee(ride, true), currency: ride.currency || 'USD' });
  } catch (error) { return sendError(res, error); }
});

router.put('/:id/cancel', protect, async (req, res) => {
  try {
    const ride = await fetchRideRowById(req.params.id);
    if (!ride) {
      return res.status(404).json({ message: 'Ride not found' });
    }
    if (TERMINAL_STATUSES.has(ride.status)) {
      return res.status(409).json({ message: 'Ride is already completed or cancelled' });
    }

    const isParent = ride.parent_id === (req.user.familyId || req.user.id);
    const isAssignedDriver = ride.driver_id && ride.driver_id === req.user.id;
    const isAdmin = req.user.role === 'admin';
    if (!isParent && !isAssignedDriver && !isAdmin) {
      return res.status(403).json({ message: 'Not authorized to cancel this ride' });
    }

    if (ride.status === 'child_picked_up' && !isAdmin) return res.status(409).json({ message: 'A trip with a child onboard cannot be cancelled. Contact support.' });
    const fee = await parentCancellationFee(ride, isParent && !isAdmin);
    const updatedRide = await updateRideRow(req.params.id, { status: 'cancelled', driver_location: null, cancellation_fee: fee }, ride.status);
    await settleCancellation(updatedRide);
    await notifyRideEvent(updatedRide);
    await closeChat(updatedRide);
    emitRideUpdate(req, updatedRide);
    return res.json(formatRideFor(req.user, updatedRide));
  } catch (error) {
    return sendError(res, error);
  }
});

// SOS from the parent or the driver of an unfinished ride: recorded as an incident
// with the time, who and where, flagged for admins and sent to them. The app asks
// for confirmation first; `confirm: true` must come with the request.
const sosLimiter = createRateLimiter({
  windowMs: 10 * 60 * 1000,
  max: 5,
  message: 'SOS already sent. KidRide support has been alerted. If anyone is in danger, call 911.',
  keyPrefix: 'sos',
  keyGenerator: (req) => (req.user && req.user.id ? `user:${req.user.id}` : null)
});
router.post('/:id/sos', protect, sosLimiter, async (req, res) => {
  if (req.body.confirm !== true) return res.status(400).json({ message: 'Confirm the SOS to send it.' });
  try {
    const ride = await fetchRideRowById(req.params.id);
    if (!ride) return res.status(404).json({ message: 'Ride not found' });
    const role = ride.parent_id === (req.user.familyId || req.user.id) ? 'parent' : ride.driver_id === req.user.id ? 'driver' : null;
    if (!role) return res.status(403).json({ message: 'Only the parent or driver of this ride can raise an SOS' });
    if (TERMINAL_STATUSES.has(ride.status)) return res.status(409).json({ message: 'This ride has ended. If anyone is in danger, call 911.' });
    const sent = req.body.location || {};
    const location = validateCoordinates(sent)
      ? { latitude: sent.latitude, longitude: sent.longitude, accuracy: sent.accuracy ?? null, source: role }
      : ride.driver_location ? { ...ride.driver_location, source: 'driver_gps' } : null;
    const note = typeof req.body.note === 'string' ? req.body.note.trim().slice(0, 300) : '';
    const { incident, ride: updated } = await recordIncident(ride, 'sos', {
      userId: req.user.id,
      role,
      location,
      details: { ...(note ? { note } : {}), ...(location ? { where: `${location.latitude.toFixed(4)}, ${location.longitude.toFixed(4)}` } : {}) }
    });
    if (role === 'parent' && ride.driver_id) await safely(() => driverChecks.flag(ride.driver_id, 'parent_sos', { rideId: ride.id }), 'Re-verification flag failed');
    emitRideUpdate(req, updated, 'ride_safety_alert');
    return res.status(201).json({ incident, ride: formatRideFor(req.user, updated) });
  } catch (error) {
    return sendError(res, error, 'Could not send the SOS. Call 911 if anyone is in danger.');
  }
});

// Incidents on a ride: admins and the ride's parent.
router.get('/:id/incidents', protect, async (req, res) => {
  try {
    const ride = await fetchRideRowById(req.params.id);
    if (!ride) return res.status(404).json({ message: 'Ride not found' });
    if (req.user.role !== 'admin' && ride.parent_id !== (req.user.familyId || req.user.id)) return res.status(403).json({ message: 'Not authorized' });
    return res.json({ incidents: await listIncidents(ride.id) });
  } catch (error) { return sendError(res, error); }
});

// Admin: mark the ride's open incidents handled and clear its flag.
router.put('/:id/incidents/resolve', protect, async (req, res) => {
  if (req.user.role !== 'admin') return res.status(403).json({ message: 'Admin required' });
  try {
    const ride = await resolveIncidents(req.params.id, req.user.id);
    if (!ride) return res.status(404).json({ message: 'Ride not found' });
    return res.json(formatRide(ride));
  } catch (error) { return sendError(res, error); }
});

// No-show: once the driver has waited the configured time at the pickup they can
// cancel the ride; the parent pays the no-show fee from the pricing settings.
const loadNoShow = async (req, res) => {
  if (!isApprovedDriver(req.user)) { res.status(403).json({ message: 'Approved driver required' }); return null; }
  const ride = await fetchRideRowById(req.params.id);
  if (!ride || ride.driver_id !== req.user.id) { res.status(404).json({ message: 'Ride not found' }); return null; }
  const pricing = await loadPricing();
  return { ride, pricing, terms: noShowTerms(pricing, ride) };
};
router.get('/:id/no-show', protect, async (req, res) => {
  try {
    const loaded = await loadNoShow(req, res);
    if (!loaded) return undefined;
    return res.json({ ...loaded.terms, currency: loaded.ride.currency || 'USD', waitMinutes: loaded.pricing.cancellation.noShowWaitMinutes });
  } catch (error) { return sendError(res, error); }
});
router.put('/:id/no-show', protect, async (req, res) => {
  try {
    const loaded = await loadNoShow(req, res);
    if (!loaded) return undefined;
    const { ride, terms } = loaded;
    if (ride.status !== 'driver_arrived_at_pickup') return res.status(409).json({ message: 'Mark that you have arrived at the pickup first.' });
    if (!terms.allowed) return res.status(409).json({ message: 'Keep waiting a little longer before recording a no-show.', availableAt: terms.availableAt });
    const updated = await updateRideRow(ride.id, { status: 'cancelled', driver_location: null, cancellation_fee: terms.fee, cancel_reason: 'no_show' }, 'driver_arrived_at_pickup', req.user.id);
    await settleCancellation(updated);
    await notifyRideEvent(updated, 'no_show');
    await closeChat(updated);
    emitRideUpdate(req, updated);
    return res.json(formatRideFor(req.user, updated));
  } catch (error) { return sendError(res, error); }
});

// The parent rates the driver of their completed ride once: 1-5 stars, tags and an
// optional comment, within RATING_WINDOW_DAYS of drop-off. Compliments are passed on
// to the driver; low ratings, and drivers whose rolling average drops under the
// review line, are flagged to admins.
router.post('/:id/rating', protect, async (req, res) => {
  const parsed = parseRating(req.body, DRIVER_TAGS);
  if (parsed.error) return res.status(400).json({ message: parsed.error });
  try {
    const ride = await fetchRideRowById(req.params.id);
    if (!ride) return res.status(404).json({ message: 'Ride not found' });
    if (req.user.role !== 'parent' || ride.parent_id !== (req.user.familyId || req.user.id)) return res.status(403).json({ message: 'Only the parent who booked this ride can rate it' });
    if (ride.status !== 'completed' || !ride.driver_id) return res.status(409).json({ message: 'Only completed rides can be rated' });
    if (!ratingWindowOpen(ride)) return res.status(409).json({ message: 'This ride is too old to rate' });
    const row = { ride_id: ride.id, parent_id: (req.user.familyId || req.user.id), driver_id: ride.driver_id, stars: parsed.stars, comment: parsed.comment };
    let { data, error } = await supabaseAdmin.from('ride_ratings').insert({ ...row, tags: parsed.tags }).select('stars, tags, comment, created_at').single();
    if (schemaMissing(error)) ({ data, error } = await supabaseAdmin.from('ride_ratings').insert(row).select('stars, comment, created_at').single());
    if (error?.code === '23505') return res.status(409).json({ message: 'You have already rated this ride' });
    if (error) throw error;
    if (parsed.stars <= 2) await safely(() => driverChecks.flag(ride.driver_id, 'low_rating', { rideId: ride.id, details: { stars: parsed.stars } }), 'Re-verification flag failed');
    await safely(async () => {
      const labels = parsed.tags.map((tag) => tagLabel(DRIVER_TAGS, tag));
      if (parsed.stars >= 4 && labels.length) await notifyRideEvent(ride, 'compliment', { stars: parsed.stars, labels });
      const summary = (await fetchRatingSummaries([ride.driver_id])).get(ride.driver_id);
      const review = needsReview(summary);
      if (parsed.stars <= 2 || review) await notifyRideEvent(ride, 'rating_low', { stars: parsed.stars, labels, average: summary.average, count: summary.count, review });
    }, 'Rating follow-up failed');
    return res.status(201).json({ rideId: ride.id, stars: data.stars, tags: data.tags || [], comment: data.comment || null, createdAt: data.created_at });
  } catch (error) {
    return sendError(res, error, 'Unable to save your rating');
  }
});

// The driver rates the family of their completed ride once (Uber-style two-way rating).
router.post('/:id/family-rating', protect, async (req, res) => {
  const parsed = parseRating(req.body, FAMILY_TAGS);
  if (parsed.error) return res.status(400).json({ message: parsed.error });
  try {
    const ride = await fetchRideRowById(req.params.id);
    if (!ride) return res.status(404).json({ message: 'Ride not found' });
    if (req.user.role !== 'driver' || ride.driver_id !== req.user.id) return res.status(403).json({ message: 'Only the driver of this ride can rate the family' });
    if (ride.status !== 'completed') return res.status(409).json({ message: 'Only completed rides can be rated' });
    if (!ratingWindowOpen(ride)) return res.status(409).json({ message: 'This ride is too old to rate' });
    const { data, error } = await supabaseAdmin.from('family_ratings')
      .insert({ ride_id: ride.id, driver_id: req.user.id, parent_id: ride.parent_id, stars: parsed.stars, tags: parsed.tags, comment: parsed.comment })
      .select('stars, tags, comment, created_at').single();
    if (error?.code === '23505') return res.status(409).json({ message: 'You have already rated this family' });
    if (error) throw error;
    return res.status(201).json({ rideId: ride.id, stars: data.stars, tags: data.tags || [], comment: data.comment || null, createdAt: data.created_at });
  } catch (error) {
    return sendError(res, error, 'Unable to save your rating');
  }
});

// The family's rating, for the driver of the ride (before pickup, like Uber's rider
// rating) and admins. Comments stay private.
router.get('/:id/family-rating', protect, async (req, res) => {
  try {
    const ride = await fetchRideRowById(req.params.id);
    if (!ride) return res.status(404).json({ message: 'Ride not found' });
    if (req.user.role !== 'admin' && ride.driver_id !== req.user.id && ride.parent_id !== (req.user.familyId || req.user.id)) return res.status(403).json({ message: 'Not your ride' });
    const summary = (await fetchFamilyRatingSummaries([ride.parent_id])).get(ride.parent_id);
    return res.json({ parentId: ride.parent_id, average: summary.average, count: summary.count, compliments: summary.compliments });
  } catch (error) {
    return sendError(res, error, 'Unable to load ratings');
  }
});

module.exports = router;
