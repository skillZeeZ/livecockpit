'use strict';
// LiveCockpit Send logs: the bundle is encrypted on the car with this PUBLIC key (RSA-OAEP + AES-256-GCM);
// only the private key (kept off the repo) opens it. URL: the log receiver (tools/logs-worker), empty until set up.
module.exports = {
    PUBLIC_KEY_PEM: "-----BEGIN PUBLIC KEY-----\nMIIBojANBgkqhkiG9w0BAQEFAAOCAY8AMIIBigKCAYEAsxEAZN813ClM8Xm2B8Is\nDx9ZkllQN9Ma2UD2oj4JREHHFrQCsu5D4PiFNu40ijUsDRGGPjfxWsb9/lb4xfvL\nhxd1cVJMgIvEYyXV+oXsP102mf4c/XV/lSbNo6qH4gnbzCD0X72MGpnV79LL8Ua+\nnmq+l0D8rGfOtpYtzLlh20g4JoveSPLb/kA2aJhmMBC+P1roy8VQtjqHjNWSKzbj\n1n7rV2LDNE5QDmqEIDOe/H0TztsCT8ehuCoxLbbqCgi5G9dhkLuzvwjpAqUYGF3R\ncSn+Vg27dm0h+7dutlA3LAGzj0hpthyCnKDBRe62rcdu+vKRGuJHVlTfwLvufVKK\nP8DbNQduA2aytftg++MLhzmZDDM6Bwmj7jl61K3y1dzb+Kz00JbVi3m2nPu7DUgM\nlM0x8ZKl6+c21XBIpFegj4AF8c7Re7G6ZGhU6H2PB69fqBmaDxSi3qf9dns0woyG\n6g4YKuwlWguo2pQnCy09n6BmxdLLOoMb8EKBIZ1ZH75pAgMBAAE=\n-----END PUBLIC KEY-----\n",
    UPLOAD_URL: 'https://livecockpit-logs.vectratech.workers.dev/upload',
};
