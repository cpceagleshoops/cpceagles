create or replace function public.log_docs()
returns trigger
language plpgsql
security definer
set search_path to 'public'
as $function$
declare
  actor text := coalesce(nullif(current_setting('app.actor', true), ''), public.my_email());
begin
  if tg_op = 'INSERT' then
    insert into public.audit(actor,coll,doc_id,action,old,new) values (actor, new.coll, new.id, 'insert', null, new.data);
    return new;
  elsif tg_op = 'UPDATE' then
    if new.data is distinct from old.data then
      insert into public.audit(actor,coll,doc_id,action,old,new) values (actor, new.coll, new.id, 'update', old.data, new.data);
    end if;
    return new;
  else
    insert into public.audit(actor,coll,doc_id,action,old,new) values (actor, old.coll, old.id, 'delete', old.data, null);
    return old;
  end if;
end $function$;
