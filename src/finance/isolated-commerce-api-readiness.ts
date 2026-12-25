import { existsSync } from 'node:fs';
import { paystackExecutionEnabled } from 'src/common/utils/paystack-secret';
const deny=():never=>{throw new Error('ISOLATED_COMMERCE_API_RUNTIME_DENIED');};
const requireText=(env:NodeJS.ProcessEnv,key:string,pattern:RegExp)=>{
 const value=env[key];if(typeof value!=='string'||!pattern.test(value))return deny();return value;
};
function localUrl(raw:string|undefined,protocols:string[],port:string,database:string) {
 try {const u=new URL(raw??'');if(!protocols.includes(u.protocol)||u.hostname!=='127.0.0.1'||u.port!==port||u.pathname!=='/'+database||!u.password||u.search||u.hash)deny();}catch{deny();}
}
export function readPrivateApiScope(env:NodeJS.ProcessEnv=process.env,dotenvPresent=existsSync('.env')){
 if(dotenvPresent||env.ARU_ISOLATED_COMMERCE_RUNTIME!=='exact-commerce-api-v1'||env.APP_ENV!=='sit'||env.PAYSTACK_DEPLOYMENT!=='sit'||
   Object.keys(env).some(k=>k.startsWith('ARU_ISOLATED_REFUND_'))||!paystackExecutionEnabled('INITIALIZE',env)||!paystackExecutionEnabled('REFUND',env))deny();
 const allowed=['ARU_ISOLATED_COMMERCE_RUNTIME','ARU_ISOLATED_COMMERCE_PILOT_ID','ARU_ISOLATED_COMMERCE_RUN_ID','ARU_ISOLATED_COMMERCE_DB_PORT','ARU_ISOLATED_COMMERCE_REDIS_PORT','ARU_ISOLATED_COMMERCE_BUYER_ID','ARU_ISOLATED_COMMERCE_MERCHANT_ID','ARU_ISOLATED_COMMERCE_APPROVER_ID','ARU_ISOLATED_COMMERCE_PROVIDER_STAGE'];
 if(Object.keys(env).some(k=>k.startsWith('ARU_ISOLATED_COMMERCE_')&&!allowed.includes(k)))deny();
 for(const name of ['PAYSTACK_SAVED_CHARGE_ENABLED','PAYSTACK_RENEWAL_ENABLED','PAYSTACK_DESTINATION_ENABLED','PAYSTACK_PAYOUT_TRANSFERS_ENABLED','PAYSTACK_PAYOUT_FINALIZE_ENABLED'])if(env[name]!=='false')deny();
 for(const name of ['PAYSTACK_SECRET_KEY','PAYSTACK_HISTORICAL_SECRET_KEY','PAYSTACK_HISTORICAL_MERCHANT_ID','PAYSTACK_SECRET','PAYSTACK_SECRET_API','PAYSTACK_TEST_SECRET_API','SENTRY_DSN','TELEGRAM_BOT_TOKEN','RESEND_API_KEY','SMTP_URL','AWS_ACCESS_KEY_ID','AWS_SECRET_ACCESS_KEY','AWS_SESSION_TOKEN','HTTP_PROXY','HTTPS_PROXY','ALL_PROXY','http_proxy','https_proxy','all_proxy','REDIS_HOST','REDIS_PORT','REDIS_USERNAME','REDIS_PASSWORD','REDIS_DB'])if(env[name])deny();
 const uuid=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
 const run=requireText(env,'ARU_ISOLATED_COMMERCE_RUN_ID',/^[a-f0-9]{24}$/);
 const pilotId=requireText(env,'ARU_ISOLATED_COMMERCE_PILOT_ID',uuid);
 const buyerId=requireText(env,'ARU_ISOLATED_COMMERCE_BUYER_ID',uuid);
 const providerStage=requireText(env,'ARU_ISOLATED_COMMERCE_PROVIDER_STAGE',/^(CONTROL|CHECKOUT_WRITE|CHECKOUT_READ)$/) as 'CONTROL'|'CHECKOUT_WRITE'|'CHECKOUT_READ';
 const approverId=requireText(env,'ARU_ISOLATED_COMMERCE_APPROVER_ID',uuid);
 if(approverId===buyerId)deny();
 const merchantId=requireText(env,'ARU_ISOLATED_COMMERCE_MERCHANT_ID',/^[A-Za-z0-9-]{1,80}$/);
 const db=requireText(env,'ARU_ISOLATED_COMMERCE_DB_PORT',/^[1-9][0-9]{4}$/),redis=requireText(env,'ARU_ISOLATED_COMMERCE_REDIS_PORT',/^[1-9][0-9]{4}$/);
 if(+db<20000||+db>65535||+redis<20000||+redis>65535||db===redis||env.PAYSTACK_SANDBOX_ACTOR_IDS!==buyerId||
   env.PAYSTACK_CUSTOMER_FEE_POLICY!=='PAYSTACK_NG_LOCAL_AUTO_PASS_V1'||env.PAYSTACK_CUSTOMER_FEE_MERCHANT_ID!==merchantId||
   env.CUSTOM_ORDER_QUEUE_REFUND_SIMULATION_ENABLED!=='false')deny();
 localUrl(env.DATABASE_URL,['postgresql:','postgres:'],db,'aru_isolated_refund_'+run);
 localUrl(env.REDIS_URL,['redis:','rediss:'],redis,'0');
 const selectedKey=providerStage==='CHECKOUT_WRITE'?'ARU_RESTRICTED_TEST_CHECKOUT_KEY':providerStage==='CHECKOUT_READ'?'ARU_RESTRICTED_TEST_VERIFY_KEY':null;
 if(env.PAYSTACK_MERCHANT_ID!==merchantId||Object.keys(env).some(k=>k.startsWith('ARU_RESTRICTED_TEST_')&&k!==selectedKey)||
   (selectedKey&&!/^rk_test_[A-Za-z0-9]{16,128}$/.test(env[selectedKey]??''))||
   ['PAYSTACK_SECRET_KEY','PAYSTACK_SECRET','PAYSTACK_SECRET_API','PAYSTACK_TEST_SECRET_API','PAYSTACK_HISTORICAL_SECRET_KEY','PAYSTACK_HISTORICAL_MERCHANT_ID'].some(k=>env[k]!==undefined))deny();
 return Object.freeze({pilotId,buyerId,merchantId,approverId,run,providerStage});
}
