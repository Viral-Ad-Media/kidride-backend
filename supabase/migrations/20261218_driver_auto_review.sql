-- Automatic approval of driver applications.
--   auto_review: the latest run of the automatic checks for the current submission
--     (ID check, face match, plate, VIN, insurance, background), each with its result
--     and reason, and the decision (approved / waiting / needs_admin). Shown to admins.
--   insurance_verification: the driver's MeasureOne insurance link (individual and data
--     request ids, status) and the policy summary once MeasureOne reports it.
alter table public.driver_applications add column if not exists auto_review jsonb;
alter table public.driver_applications add column if not exists insurance_verification jsonb;

notify pgrst, 'reload schema';
