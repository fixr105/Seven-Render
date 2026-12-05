/** Mirror of backend `JourneyView` — the only Fintree data the browser ever sees. */
export type FintreeRoute =
  | 'not_started' | 'aadhaar_pending' | 'bureau_pending' | 'bureau_retry' | 'bureau_rejected'
  | 'loan_details' | 'applicants' | 'applicant_aadhaar' | 'ready_to_submit' | 'final_validation'
  | 'check_final' | 'unknown';

export type FintreeDecision = 'approved' | 'rejected' | 'pending';

export type FintreeApplicantView = {
  applicant_type: string;
  name: string;
  mobile_masked: string;
  otp_verified: boolean;
  aadhaar_status: string | null;
  kyc_url: string | null;
  saved_to_fintree: boolean;
};

export type FintreeJourney = {
  enabled: boolean;
  decision: FintreeDecision;
  decision_override: string | null;
  file_id: string;
  lan: string | null;
  route: FintreeRoute;
  next_step: string | null;
  status: string | null;
  stage: string | null;
  aadhaar_status: string | null;
  kyc_url: string | null;
  bureau_status: string | null;
  bureau_score: number | null;
  can_continue: boolean | null;
  booking: { loan_details_saved?: boolean; guarantor_saved?: boolean; co_applicant_saved?: boolean; submitted?: boolean } | null;
  amounts: { asset_amount: number | null; loan_amount: number | null; processing_fee: number | null; gps_charges: number | null; interest_rate: number | null; loan_tenure: number | null };
  poll_again: boolean;
  last_error_code: string | null;
  last_user_message: string | null;
  submitted_at: string | null;
  last_polled: string | null;
  ops_note: string | null;
  applicants: FintreeApplicantView[];
};

export type FintreeProduct = { id: number | string; battery_type?: string; battery_name?: string; e_rickshaw_model?: string; price?: number };

export type FintreeDealer = { dealer_id: string | null; status: string | null; usable: boolean; products: FintreeProduct[] };
