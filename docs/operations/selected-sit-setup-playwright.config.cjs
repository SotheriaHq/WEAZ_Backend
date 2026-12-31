const {defineConfig,devices}=require('@playwright/test');
if(process.env.GITHUB_ACTIONS!=='true'||process.env.SELECTED_SIT_SUPERADMIN_DISPOSABLE_TEST!=='1')throw Error('Official disposable browser CI only');
module.exports=defineConfig({testDir:__dirname,testMatch:'selected-sit-setup-private.lifecycle.spec.cjs',workers:1,retries:0,
  forbidOnly:true,reporter:'line',use:{...devices['iPhone 13'],browserName:'chromium',serviceWorkers:'block',trace:'off',screenshot:'off',video:'off'},
  outputDir:'.selected-sit-setup-test-results'});
