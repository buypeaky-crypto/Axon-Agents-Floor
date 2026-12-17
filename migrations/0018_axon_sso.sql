create table if not exists axon_sso_pending (
  state_hash text primary key,
  nonce_hash text not null,
  provider text not null,
  redirect_uri text not null,
  expires_at timestamptz not null,
  used_at timestamptz,
  code_challenge text
);

create table if not exists axon_sso_codes (
  code_hash text primary key,
  provider text not null,
  subject text not null,
  email text,
  email_verified boolean not null,
  name text,
  state_hash text not null,
  nonce_hash text not null,
  redirect_uri text not null,
  jti text not null unique,
  expires_at timestamptz not null,
  used_at timestamptz,
  code_challenge text
);

create table if not exists axon_sso_signing_key (
  kid text primary key,
  public_jwk text not null,
  private_pem text not null,
  created_at timestamptz not null default now()
);
