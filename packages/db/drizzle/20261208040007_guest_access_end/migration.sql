ALTER TABLE "invitations" ADD COLUMN "access_expires_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "memberships" ADD COLUMN "access_expires_at" timestamp with time zone;--> statement-breakpoint
CREATE OR REPLACE FUNCTION provider_opens_workspace(provider_workspace_id text, opened_workspace_id text, opening_user_id text)
RETURNS boolean LANGUAGE sql STABLE AS $$
  with claimed as (
    select domain_claims.workspace_id from domain_claims join users on users.id = opening_user_id
    where domain_claims.domain = split_part(users.email, '@', 2) and domain_claims.verified_at is not null),
  membership as (
    select memberships.role, memberships.access_expires_at from memberships
    where memberships.workspace_id = opened_workspace_id and memberships.user_id = opening_user_id
      and memberships.removed_at is null),
  external_guest as (
    select 1 from membership where membership.role = 'external-guest'
    union all
    select 1 from invitations join users on users.id = opening_user_id
    where not exists(select 1 from membership) and invitations.workspace_id = opened_workspace_id
      and invitations.email = users.email and invitations.role = 'external-guest'
      and invitations.revoked_at is null and invitations.accepted_at is null and invitations.expires_at > now())
  select not exists(select 1 from membership where membership.access_expires_at <= now()) and case
    when provider_workspace_id is null then
      not exists(select 1 from claimed)
      and (
        not exists(select 1 from workspace_sso where workspace_sso.workspace_id = opened_workspace_id)
        or exists(select 1 from external_guest)
          and exists(select 1 from domain_claims
            where domain_claims.workspace_id = opened_workspace_id and domain_claims.verified_at is not null))
    when not exists(select 1 from workspace_sso where workspace_sso.workspace_id = provider_workspace_id) then false
    when opened_workspace_id = provider_workspace_id then
      exists(select 1 from claimed where claimed.workspace_id = provider_workspace_id)
      or not exists(select 1 from domain_claims
        where domain_claims.workspace_id = provider_workspace_id and domain_claims.verified_at is not null)
    else
      not exists(select 1 from workspace_sso where workspace_sso.workspace_id = opened_workspace_id)
      and exists(select 1 from claimed where claimed.workspace_id = provider_workspace_id)
  end
$$;
