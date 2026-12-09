-- ManaVault: per gebruiker alleen Scryfall-printing ID, finish en quantity.
-- Kaartmetadata en prijsindicaties worden via de Render-server bij Scryfall opgehaald.

create table if not exists public.collection (
  user_id uuid not null references auth.users(id) on delete cascade,
  scryfall_id text not null,
  finish text not null default 'nonfoil' check (finish in ('nonfoil', 'foil', 'etched')),
  quantity integer not null default 1 check (quantity > 0),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  primary key (user_id, scryfall_id, finish)
);

create index if not exists collection_user_created_idx
  on public.collection (user_id, created_at desc);

alter table public.collection enable row level security;

revoke all on table public.collection from anon;
grant select, insert, update, delete on table public.collection to authenticated;

drop policy if exists "Users can read their own collection" on public.collection;
create policy "Users can read their own collection"
  on public.collection for select to authenticated
  using ((select auth.uid()) = user_id);

drop policy if exists "Users can add to their own collection" on public.collection;
create policy "Users can add to their own collection"
  on public.collection for insert to authenticated
  with check ((select auth.uid()) = user_id);

drop policy if exists "Users can update their own collection" on public.collection;
create policy "Users can update their own collection"
  on public.collection for update to authenticated
  using ((select auth.uid()) = user_id)
  with check ((select auth.uid()) = user_id);

drop policy if exists "Users can delete from their own collection" on public.collection;
create policy "Users can delete from their own collection"
  on public.collection for delete to authenticated
  using ((select auth.uid()) = user_id);

create or replace function public.set_collection_updated_at()
returns trigger
language plpgsql
as $$
begin
  new.updated_at = now();
  return new;
end;
$$;

drop trigger if exists collection_updated_at on public.collection;
create trigger collection_updated_at
before update on public.collection
for each row execute procedure public.set_collection_updated_at();

-- Lightweight totals for the dashboard; the card rows themselves stay paginated in the UI.
create or replace function public.collection_stats()
returns jsonb
language sql
stable
as $$
  select jsonb_build_object(
    'unique_printings', count(*),
    'total_quantity', coalesce(sum(quantity), 0)
  )
  from public.collection
  where user_id = auth.uid();
$$;

revoke all on function public.collection_stats() from public, anon;
grant execute on function public.collection_stats() to authenticated;


-- Atomically add a reviewed scan session. This avoids quantity races and saves
-- one row per printing + finish rather than one row per physical copy.
create or replace function public.add_collection_batch(items jsonb)
returns void
language plpgsql
security invoker
set search_path = public
as $$
begin
  if auth.uid() is null then
    raise exception 'Authentication required';
  end if;

  insert into public.collection (user_id, scryfall_id, finish, quantity)
  select auth.uid(), item.scryfall_id, item.finish, greatest(item.quantity, 1)
  from jsonb_to_recordset(items) as item(
    scryfall_id text,
    finish text,
    quantity integer
  )
  where item.scryfall_id is not null
    and item.finish in ('nonfoil', 'foil', 'etched')
    and item.quantity > 0
  on conflict (user_id, scryfall_id, finish)
  do update set
    quantity = public.collection.quantity + excluded.quantity,
    updated_at = now();
end;
$$;

revoke all on function public.add_collection_batch(jsonb) from public, anon;
grant execute on function public.add_collection_batch(jsonb) to authenticated;
