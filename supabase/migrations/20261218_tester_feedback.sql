-- Reports, experiences and suggestions sent by testers from the feedback form
-- on the test-apps site (kidride-test-apps.vercel.app/feedback). Testers do not
-- sign in, so anyone with the form can send one; only KidRide's team reads them,
-- on the admin site's Tester feedback page (through the API, service role).
--
-- Screenshots go in the private storage bucket "tester-feedback", one folder per
-- report (<report id>/<n>.<ext>). The form uploads them with one-off signed links
-- the API hands out, and the admin page shows them with links that last an hour.

create table if not exists public.tester_feedback (
  id uuid primary key default gen_random_uuid(),
  created_at timestamptz not null default timezone('utc', now()),
  kind text not null check (kind in ('problem', 'experience', 'suggestion')),
  app text not null check (app in ('parent', 'driver', 'both', 'other')),
  rating smallint check (rating between 1 and 5),
  summary text not null check (char_length(summary) between 1 and 200),
  details text not null check (char_length(details) between 1 and 5000),
  steps text check (char_length(steps) <= 3000),
  phone_model text check (char_length(phone_model) <= 100),
  tester_name text check (char_length(tester_name) <= 100),
  tester_contact text check (char_length(tester_contact) <= 200),
  user_agent text check (char_length(user_agent) <= 300),
  screenshot_paths text[] not null default '{}',
  status text not null default 'new' check (status in ('new', 'seen', 'done')),
  admin_note text check (char_length(admin_note) <= 2000),
  updated_at timestamptz not null default timezone('utc', now())
);

create index if not exists tester_feedback_created_idx on public.tester_feedback (created_at desc);

-- Same model as the other tables: apps never touch it directly.
alter table public.tester_feedback enable row level security;
revoke all on public.tester_feedback from anon, authenticated;
grant all on public.tester_feedback to service_role;

-- Private bucket for the screenshots: images only, 8 MB each at most.
insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('tester-feedback', 'tester-feedback', false, 8388608, array['image/jpeg', 'image/png', 'image/webp'])
on conflict (id) do nothing;

notify pgrst, 'reload schema';
