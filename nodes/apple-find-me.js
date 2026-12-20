module.exports = function(RED) {
    "use strict";

    var urllib = require("urllib");
    var moment = require('moment-timezone');
    var GeoPoint = require('geopoint');
    var bodyParser = require('body-parser');
    var path = require('path');
    var os = require('os');
    var { ICloudClient } = require('./lib/icloud');

    // Persisted iCloud sessions (trust token + cookies) so 2FA is only needed once
    var SessionDir = path.join(RED.settings.userDir || path.join(os.homedir(), '.node-red'), 'apple-find-me');

    var StatusTexts = {
        MFA_REQUIRED: "2FA code required - open the Apple account config node",
        AUTHENTICATING: "Signing in to iCloud...",
        AUTH_FAILED: "Sign-in failed - check Apple ID and password",
        ACCOUNT_LOCKED: "Apple ID locked by Apple",
        RATE_LIMITED: "Sign-in rate limited by Apple - retry later",
        TERMS_UPDATE: "Accept the new iCloud terms on icloud.com",
        NO_ACCOUNT: "A valid Apple-Account is required"
    };

    /**
     * Fetch Find My devices through the account's iCloud client.
     * The callback signature mirrors the former urllib callback: (err, data, res)
     */
    function findMyRequest(account, callback) {
        if (!account || !account.client) {
            callback(new Error("No account"), null, { statusCode: "NO_ACCOUNT", statusMessage: StatusTexts.NO_ACCOUNT });
            return;
        }
        account.client.refreshDevices().then(
            function(devices) { callback(null, { content: devices }, { statusCode: 200 }); },
            function(err) { callback(err, null, { statusCode: err.code || -1, statusMessage: err.message }); }
        );
    }

    /**
     * Run a Find My device action (play sound / send message) with an urllib-like callback.
     */
    function findMyAction(account, action, callback) {
        if (!account || !account.client) {
            callback(new Error("No account"), null, { statusCode: "NO_ACCOUNT", statusMessage: StatusTexts.NO_ACCOUNT });
            return;
        }
        action(account.client).then(
            function(data) { callback(null, data, { statusCode: 200 }); },
            function(err) {
                var code = err.code === "HTTP_ERROR" && err.httpStatus ? err.httpStatus : (err.code || -1);
                callback(err, null, { statusCode: code, statusMessage: err.message });
            }
        );
    }

    /**
     * Show the status for a failed device request
     */
    function showRequestError(node, result) {
        if (result.code === "MFA_REQUIRED" || result.code === "AUTHENTICATING") {
            node.status({ fill: "yellow", shape: "ring", text: StatusTexts[result.code] });
        } else if (StatusTexts[result.code]) {
            node.status({ fill: "red", shape: "dot", text: StatusTexts[result.code] });
            node.warn(result.message || StatusTexts[result.code]);
        } else {
            node.status({ fill: "red", shape: "dot", text: "Error: " + (result.message || result.code) });
            node.warn(result.message || ("ErrorCode: " + result.code));
        }
    }


    /**
    * Get Random Object from an Object Array
    * @param {*} ObjectArray 
    * @returns 
    */
    function getRandomObject(ObjectArray) {  
        // get random index value
        const randomIndex = Math.floor(Math.random() * ObjectArray.length);
        // get random object
        const obj = ObjectArray[randomIndex];
        return obj;
    }


    function AppleFindMeAccount(config) {
        RED.nodes.createNode(this, config);
        var node = this;
        node.appleid = this.credentials.appleid;
        node.password = this.credentials.password;
        //node.showfmly = config.showfmly;
        node.timezone = config.timezone;
        node.timeformat = config.timeformat;
        node.timeout = config.timeout;

        node.client = new ICloudClient({
            username: node.appleid,
            password: node.password,
            dataDir: SessionDir,
            timeout: (parseFloat(node.timeout) || 5) * 1000,
            log: function(text) { node.debug(text); }
        });
        node.client.on("status", function(status) {
            if (status.status === "mfa_required" && !status.message) {
                node.warn("Apple requires a two-factor authentication code. Open the Apple account config node in the editor to enter it.");
            } else if (status.status === "error" && status.message) {
                node.error("iCloud sign-in failed: " + status.message);
            } else if (status.status === "ready") {
                node.log("Signed in to iCloud");
            }
        });

        if (node.appleid && node.password) {
            node.client.authenticate().catch(function() {
                // Reported through the status event
            });
        }

        node.on("close", function(removed, done) {
            if (removed) {
                node.client.clearSession();
            }
            node.client.close();
            done();
        });
    }



    /**
     * Get Random Object from an Object Array
     * @param {*} ObjectArray 
     * @returns 
     */
    function getRandomObject(ObjectArray) {

        // get random index value
        const randomIndex = Math.floor(Math.random() * ObjectArray.length);

        // get random object
        const obj = ObjectArray[randomIndex];

        return obj;
    }

    function checkICloudWithInvervall(config) {
        RED.nodes.createNode(this, config);
        var node = this;
        this.credentials = RED.nodes.getNode(config.account);
        this.repeat = config.triggerInterval;
        this.interval_id = null;

        this.interval_id = setInterval(function() {
            node.emit("input", {});
        }, this.repeat);

        this.on('input', async function(msg) {
            //Check if Apple ID and Password is not empty
            if (this.credentials == null || this.credentials == undefined || this.credentials.appleid == undefined || this.credentials.appleid == ""  || this.credentials.password == "" || this.credentials.password == undefined) {
                node.status({ fill: "red", shape: "dot", text: "A valid Apple-Account is required" });
            }
            //Checking if GeoAPI an API where need's a API-KEY
            else if (config.geoAPI != "osm" && config.geoApiKey == "") {
                node.status({ fill: "red", shape: "dot", text: "A API-Key for Geolocation is required" });
            } else {
                node.status({});

                var DeviceRequest = new Promise(rtn => {
                    findMyRequest(this.credentials,
                        function(err, data, res) {
                            if (!err && res.statusCode == 200) {
                                var devices = {};

                                //Build Model-List
                                data.content.forEach(function(entry) {
                                    devices[entry.modelDisplayName] = [];
                                });

                                //Build Devices
                                data.content.forEach(async function(entry) {
                                    var DevColor = "";
                                    if (!entry.deviceColor && entry.deviceColor != "" && entry.deviceColor != undefined) {
                                        DevColor = "-" + entry.deviceColor;
                                    }
                                    //Build Image URL
                                    var deviceImageUrlSmall = 'https://statici.icloud.com/fmipmobile/deviceImages-9.0/' + entry.deviceClass + '/' + entry.rawDeviceModel + DevColor + '/online-infobox.png';
                                    var deviceImageUrlMedium = 'https://statici.icloud.com/fmipmobile/deviceImages-9.0/' + entry.deviceClass + '/' + entry.rawDeviceModel + DevColor + '/online-infobox__2x.png';
                                    var deviceImageUrlLarge = 'https://statici.icloud.com/fmipmobile/deviceImages-9.0/' + entry.deviceClass + '/' + entry.rawDeviceModel + DevColor + '/online-infobox__3x.png';

                                    //Check if entry has location object
                                    if (entry.location === undefined || entry.location === null) {
                                        //Entry has no Location Information
                                        var NewDeviceEntryWithoutLocationInfo = {
                                            "modelName": entry.deviceDisplayName,
                                            "modelImageLink_Small": deviceImageUrlSmall,
                                            "modelImageLink_Medium": deviceImageUrlMedium,
                                            "modelImageLink_Large": deviceImageUrlLarge,
                                            "deviceID": entry.id,
                                            "displayName": entry.name,
                                            "batteryLevel": Math.round(entry.batteryLevel * 100),
                                            "batteryState": entry.batteryStatus,
                                            "locationInfo": null,
                                            "refreshTimeStamp": moment(new Date()).tz(RED.nodes.getNode(config.account).timezone).format(RED.nodes.getNode(config.account).timeformat),
                                        };
                                        //Add Entry without LocationInfo-Object
                                        devices[entry.modelDisplayName].push(NewDeviceEntryWithoutLocationInfo);
                                    } else {
                                        var CurrentPlace = "";
                                        var Distances = [];

                                        //Check if Places are set
                                        if (config.places.length > 0) {
                                            var LocationsWithDistance = [];
                                            var currentLocation = new GeoPoint(entry.location.latitude, entry.location.longitude);

                                            for (var i = 0; i < config.places.length; i++) {
                                                var distanceObj = {
                                                    "name": config.places[i].name,
                                                    "distance_in_meter": 0,
                                                    "distance_in_km": 0,
                                                    "distance_in_miles": 0
                                                }
                                                var LocationCoordinates = new GeoPoint(parseFloat(config.places[i].lat), parseFloat(config.places[i].lon));
                                                distanceObj.distance_in_meter = parseInt((currentLocation.distanceTo(LocationCoordinates, true) * 1000).toString().split(".")[0]);
                                                distanceObj.distance_in_km = parseFloat((currentLocation.distanceTo(LocationCoordinates, true)).toFixed(2));
                                                distanceObj.distance_in_miles = parseFloat(((currentLocation.distanceTo(LocationCoordinates, true) * 1000 ) / 1609).toFixed(2));
                                                LocationsWithDistance.push(distanceObj);
                                                Distances.push(distanceObj);
                                            }

                                            const smallestDistanceValue = LocationsWithDistance.reduce((acc, loc) => acc.distance_in_meter < loc.distance_in_meter ? acc : loc);
                                            if (smallestDistanceValue.distance_in_meter < config.distanceInMeter) {
                                                CurrentPlace = smallestDistanceValue.name;
                                            } else {
                                                CurrentPlace = "UNKNOWN";
                                            }
                                        } else {
                                            Distances = "<NO PLACES DEFINDED>";
                                            CurrentPlace = "<NO PLACES DEFINDED>";
                                        }

                                        //Build Maps URL's
                                        var OSMUrl = "https://www.openstreetmap.org/index.html?lat=" + entry.location.latitude + "&lon=" + entry.location.longitude + "&mlat=" + entry.location.latitude + "&mlon=" + entry.location.longitude + "&zoom=15&layers=M";
                                        var GoogleMapsUrl = "https://www.google.com/maps/place/" + entry.location.latitude + "+" + entry.location.longitude + "/@" + entry.location.latitude + "," + entry.location.longitude + ",15z";

                                        var NewDeviceEntryWithLocationInfo = {
                                            "modelName": entry.deviceDisplayName,
                                            "modelImageLink_Small": deviceImageUrlSmall,
                                            "modelImageLink_Medium": deviceImageUrlMedium,
                                            "modelImageLink_Large": deviceImageUrlLarge,
                                            "deviceID": entry.id,
                                            "displayName": entry.name,
                                            "batteryLevel": Math.round(entry.batteryLevel * 100),
                                            "batteryState": entry.batteryStatus,
                                            "locationInfo": {
                                                "distances": Distances,
                                                "altitude": entry.location.altitude,
                                                "latitude": entry.location.latitude,
                                                "longitude": entry.location.longitude,
                                                "isInaccurate": entry.location.isInaccurate,
                                                "isOld": entry.location.isOld,
                                                "positionType": entry.location.positionType,
                                                "horizontalAccuracy": entry.location.horizontalAccuracy,
                                                "verticalAccuracy": entry.location.verticalAccuracy,
                                                "currentPlace": CurrentPlace,
                                                "currentAddress": null,
                                                "osmUrl": OSMUrl,
                                                "googleUrl": GoogleMapsUrl,
                                                "locationTimeStamp": moment(new Date(entry.location.timeStamp)).tz(RED.nodes.getNode(config.account).timezone).format(RED.nodes.getNode(config.account).timeformat)
                                            },
                                            "refreshTimeStamp": moment(new Date()).tz(RED.nodes.getNode(config.account).timezone).format(RED.nodes.getNode(config.account).timeformat),
                                        };
                                        //Add Entry with LocationInfo-Object
                                        devices[entry.modelDisplayName].push(NewDeviceEntryWithLocationInfo);
                                    }
                                });
                                rtn({ "status": true, "code": 0, "data": devices });
                            } else {
                                rtn({ "status": false, "code": res.statusCode, "message": res.statusMessage, "data": null });
                            }

                        });
                });

                //Build Default Payload
                msg.payload = {};

                node.status({ fill: "blue", shape: "dot", text: "Fetching Devices..." });

                //Wait for Device-Request
                var DeviceRequestResult = await DeviceRequest;

                console.log(DeviceRequestResult);

                if (DeviceRequestResult.status) {
                    msg.payload = DeviceRequestResult.data;
                    var DeviceCounter = 0;
                    for (var prop in DeviceRequestResult.data) {
                        DeviceCounter += DeviceRequestResult.data[prop].length;
                    }
                    node.status({ fill: "green", shape: "dot", text: DeviceCounter + " devices found" });

                    try {
                        for (var item in msg.payload) {
                            for (var device in msg.payload[item]) {
                                if (msg.payload[item][device].locationInfo === undefined || msg.payload[item][device].locationInfo === null) {
                                    continue;
                                } else {

                                    //Build Address-Crawl URL's
                                    var GeolocationUrlArray = [

                                        {id:"osm", url:`https://nominatim.openstreetmap.org/reverse?format=json&accept-language=de-DE&lat=${msg.payload[item][device].locationInfo.latitude}&lon=${msg.payload[item][device].locationInfo.longitude}&zoom=18&addressdetails=1`},
                                        {id:"here", url:`https://revgeocode.search.hereapi.com/v1/revgeocode?at=${msg.payload[item][device].locationInfo.latitude.toFixed(6)},${msg.payload[item][device].locationInfo.longitude.toFixed(6)}&apiKey=${config.geoApiKey}`},
                                        {id:"bing", url:`https://dev.virtualearth.net/REST/v1/Locations/${msg.payload[item][device].locationInfo.latitude.toFixed(6)},${msg.payload[item][device].locationInfo.longitude.toFixed(6)}?incl=ciso2&inclnb=1&key=${config.geoApiKey}`},
                                        {id:"google", url:`https://maps.googleapis.com/maps/api/geocode/json?latlng=${msg.payload[item][device].locationInfo.latitude},${msg.payload[item][device].locationInfo.longitude}&language=de&key=${config.geoApiKey}`},
                                        {id:"geoapify", url:`https://api.geoapify.com/v1/geocode/reverse?lat=${msg.payload[item][device].locationInfo.latitude}&lon=${msg.payload[item][device].locationInfo.longitude}&apiKey=${config.geoApiKey}`},
                                        {id:"locationiq_eu", url:`https://eu1.locationiq.com/v1/reverse?key=${config.geoApiKey}&lat=${msg.payload[item][device].locationInfo.latitude}&lon=${msg.payload[item][device].locationInfo.longitude}&format=json`},
                                        {id:"locationiq_usa", url:`https://us1.locationiq.com/v1/reverse?key=${config.geoApiKey}&lat=${msg.payload[item][device].locationInfo.latitude}&lon=${msg.payload[item][device].locationInfo.longitude}&format=json`},
                                        {id:"positionstack", url:`http://api.positionstack.com/v1/reverse?access_key=${config.geoApiKey}&query=${msg.payload[item][device].locationInfo.latitude},${msg.payload[item][device].locationInfo.longitude}&output=json&limit=1`},
                                        {id:"tomtom", url:`https://api.tomtom.com/search/2/reverseGeocode/${msg.payload[item][device].locationInfo.latitude}%2C${msg.payload[item][device].locationInfo.longitude}?key=${config.geoApiKey}&ext=json`},
                                        
                                    ];

                                    //Build Elevation Address-Crawl URL's (We need multible Adresses to bypass Rate Limit or Error 429 )
                                    var ElevationUrlArray = [
                                        
                                        {id:1, url:`https://api.opentopodata.org/v1/eudem25m?locations=${msg.payload[item][device].locationInfo.latitude},${msg.payload[item][device].locationInfo.longitude}`},
                                        {id:2, url:`https://api.open-elevation.com/api/v1/lookup?locations=${msg.payload[item][device].locationInfo.latitude},${msg.payload[item][device].locationInfo.longitude}`}
                                    
                                    ];

                                    var OpenEvaltionAPIUrl = getRandomObject(ElevationUrlArray);

                                    //Crawl Address in Sub-Request
                                    var crawledAddress = new Promise(rtn => {
                                        var usedUrl = GeolocationUrlArray.find((item) => item.id == config.geoAPI);

                                        urllib.request(usedUrl.url, {
                                            method: 'GET',
                                            rejectUnauthorized: false,
                                            dataType: 'json',
                                            timeout: RED.nodes.getNode(config.account).timeout * 1000
                                        },
                                        function(err, data, res) {
                                            if (config.geoAPI === 'osm') {
                                                if (!err && res.statusCode == 200) {
                                                    var CurrentAddress = "";
                                                    if (data.hasOwnProperty('address')) {
                                                        var AddressObject = data.address;
                                                        if (AddressObject.hasOwnProperty('road')) {
                                                            CurrentAddress += AddressObject.road;
                                                            if (AddressObject.hasOwnProperty('house_number')) {
                                                                CurrentAddress += " " + AddressObject.house_number;
                                                            } 
                                                            CurrentAddress += ", ";
                                                        }
                                                        if (AddressObject.hasOwnProperty('postcode')) {
                                                            CurrentAddress += AddressObject.postcode + " ";
                                                        }
                                                        if (AddressObject.hasOwnProperty('village')) {
                                                            CurrentAddress += AddressObject.village;
                                                        } else {
                                                            if (AddressObject.hasOwnProperty('town')) {
                                                                CurrentAddress += AddressObject.town;
                                                            }
                                                        }
                                                    } else {
                                                        CurrentAddress = "Response has no Address Object";
                                                    }
                                                    rtn(CurrentAddress);
                                                }else if(res.statusCode == 401){
                                                    rtn("< API-Key not valid >");
                                                }else {
                                                    rtn(`< ErrorCode ${res.statusCode}>`);
                                                }
                                            }else if (config.geoAPI === 'bing') {
                                                if (!err && res.statusCode == 200) {
                                                    var CurrentAddress = data.resourceSets[0].resources[0].address.formattedAddress;
                                                    rtn(CurrentAddress);
                                                } else {
                                                    if (res.statusCode == 401) {
                                                        rtn("< No valid API-KEY >");
                                                    }else{
                                                        rtn(`< ErrorCode ${res.statusCode}>`);
                                                    }
                                                }
                                            }else if (config.geoAPI  === 'here') {
                                                if (!err && res.statusCode == 200) {
                                                    try {
                                                        var CurrentAddress = data.items[0].address.label;
                                                        rtn(CurrentAddress);
                                                    } catch (e) {
                                                        rtn(`< Error ${e}>`);
                                                    }
                                                }else if(res.statusCode == 401){
                                                    rtn("< API-Key not valid >");
                                                }else {
                                                    rtn(`< ErrorCode ${res.statusCode}>`);
                                                }
                                            }else if (config.geoAPI  === 'google') {
                                                if (!err && res.statusCode == 200) {
                                                    if (data.status == "OK") {
                                                        var CurrentAddress = data.results[0].formatted_address;
                                                        rtn(CurrentAddress);
                                                    } else {
                                                        rtn(`< Error ${data.status}>`);
                                                    }
                                                }else if(res.statusCode == 401){
                                                    rtn("< API-Key not valid >");
                                                }else {
                                                    rtn(`< ErrorCode ${res.statusCode}>`);
                                                }
                                            }else if (config.geoAPI === 'geoapify') {
                                                if (!err && res.statusCode == 200) {
                                                    try {
                                                        var CurrentAddress = data.features[0].properties.formatted;
                                                        rtn(CurrentAddress);
                                                    } catch (e) {
                                                        rtn(`< Error ${e}>`);
                                                    }
                                                }else if(res.statusCode == 401){
                                                    rtn("< API-Key not valid >");
                                                }else {
                                                    rtn(`< ErrorCode ${res.statusCode}>`);
                                                }
                                            }else if (config.geoAPI  === 'locationiq_eu'|| config.geoAPI === 'locationiq_usa') {
                                                if (!err && res.statusCode == 200) {
                                                    try {
                                                        var CurrentAddress = data.display_name;
                                                        rtn(CurrentAddress);
                                                    } catch (e) {
                                                        rtn(`< Error ${e}>`);
                                                    }
                                                }else if(res.statusCode == 401){
                                                    rtn("< API-Key not valid >");
                                                }else {
                                                    rtn(`< ErrorCode ${res.statusCode}>`);
                                                }
                                            } else if (config.geoAPI === 'positionstack') {
                                                if (!err && res.statusCode == 200) {
                                                    try {
                                                        var CurrentAddress = data.data[0].label; 
                                                        rtn(CurrentAddress);
                                                    } catch (e) {
                                                        rtn(`< Error ${e}>`);
                                                    }
                                                }else if(res.statusCode == 401){
                                                    rtn("< API-Key not valid >");
                                                }else {
                                                    rtn(`< ErrorCode ${res.statusCode}>`);
                                                }
                                            } else if (config.geoAPI  === 'tomtom') {
                                                if (!err && res.statusCode == 200) {
                                                    try {
                                                        var CurrentAddress = data.addresses[0].address.freeformAddress;
                                                        rtn(CurrentAddress);
                                                    } catch (e) {
                                                        rtn(`< Error ${e}>`);
                                                    }
                                                }else if(res.statusCode == 401){
                                                    rtn("< API-Key not valid >");
                                                }else {
                                                    rtn(`< ErrorCode ${res.statusCode}>`);
                                                }
                                            }
                                        });
                                    });
                                    msg.payload[item][device].locationInfo.currentAddress = await crawledAddress;


                                    //Crawl Elevevation
                                    var crawledElevation = new Promise(rtn => {
                                        urllib.request(OpenEvaltionAPIUrl.url, {
                                            method: 'GET',
                                            rejectUnauthorized: false,
                                            dataType: 'json',
                                            timeout: RED.nodes.getNode(config.account).timeout * 1000
                                        },
                                        function(err, data, res) {
                                            if (!err && res.statusCode == 200) {
                                                try {
                                                    rtn(parseInt(data.results[0].elevation.toFixed(2)));
                                                } catch (e) {
                                                    node.error('Error: ' + e);
                                                    node.debug('Get Elevation: ' + OpenEvaltionAPIUrl.url);
                                                    rtn("<Error: " + e + ">");
                                                }
                                            } else {
                                                if (err){
                                                    node.error('Error: ' + err);
                                                }else{
                                                    node.error(`Error HTTP-Request-Code: ${res.statusCode}`);
                                                }
                                                rtn("0");
                                            }
                                        });
                                    })
                                    msg.payload[item][device].locationInfo.altitude = await crawledElevation;

                                }
                            };
                        }
                    } catch (e) {
                        node.status({ fill: "red", shape: "dot", text: JSON.stringify(e) });
                    }

                    //Send Data
                    node.send(msg);
                } else {
                    showRequestError(node, DeviceRequestResult);
                }
            }
        });

        this.on("close", function() {
            if (this.interval_id !== null) {
                clearInterval(this.interval_id);
            }
        });

        node.emit("input", {});
    }

    function checkICloudWithPayload(config) {
        RED.nodes.createNode(this, config);
        var node = this;
        this.credentials = RED.nodes.getNode(config.account);

        this.on('input', async function(msg) {
            //Check if Apple ID and Password is not empty
            if (this.credentials == null || this.credentials == undefined || this.credentials.appleid == undefined || this.credentials.appleid == ""  || this.credentials.password == "" || this.credentials.password == undefined) {
                node.status({ fill: "red", shape: "dot", text: "A valid Apple-Account is required" });
            }
            //Checking if GeoAPI an API where need's a API-KEY
            else if (config.geoAPI != "osm" && config.geoApiKey == "") {
                node.status({ fill: "red", shape: "dot", text: "A API-Key for Geolocation is required" });
            } else {
                node.status({});

                var DeviceRequest = new Promise(rtn => {
                    findMyRequest(this.credentials,
                        function(err, data, res) {
                            if (!err && res.statusCode == 200) {
                                var devices = {};

                                //Build Model-List
                                data.content.forEach(function(entry) {
                                    devices[entry.modelDisplayName] = [];
                                });

                                //Build Devices
                                data.content.forEach(async function(entry) {
                                    var DevColor = "";
                                    if (!entry.deviceColor && entry.deviceColor != "" && entry.deviceColor != undefined) {
                                        DevColor = "-" + entry.deviceColor;
                                    }
                                    //Build Image URL
                                    var deviceImageUrlSmall = 'https://statici.icloud.com/fmipmobile/deviceImages-9.0/' + entry.deviceClass + '/' + entry.rawDeviceModel + DevColor + '/online-infobox.png';
                                    var deviceImageUrlMedium = 'https://statici.icloud.com/fmipmobile/deviceImages-9.0/' + entry.deviceClass + '/' + entry.rawDeviceModel + DevColor + '/online-infobox__2x.png';
                                    var deviceImageUrlLarge = 'https://statici.icloud.com/fmipmobile/deviceImages-9.0/' + entry.deviceClass + '/' + entry.rawDeviceModel + DevColor + '/online-infobox__3x.png';

                                    //Check if entry has location object
                                    if (entry.location === undefined || entry.location === null) {
                                        //Entry has no Location Information
                                        var NewDeviceEntryWithoutLocationInfo = {
                                            "modelName": entry.deviceDisplayName,
                                            "modelImageLink_Small": deviceImageUrlSmall,
                                            "modelImageLink_Medium": deviceImageUrlMedium,
                                            "modelImageLink_Large": deviceImageUrlLarge,
                                            "deviceID": entry.id,
                                            "displayName": entry.name,
                                            "batteryLevel": Math.round(entry.batteryLevel * 100),
                                            "batteryState": entry.batteryStatus,
                                            "locationInfo": null,
                                            "refreshTimeStamp": moment(new Date()).tz(RED.nodes.getNode(config.account).timezone).format(RED.nodes.getNode(config.account).timeformat),
                                        };
                                        //Add Entry without LocationInfo-Object
                                        devices[entry.modelDisplayName].push(NewDeviceEntryWithoutLocationInfo);
                                    } else {
                                        var CurrentPlace = "";
                                        var Distances = [];

                                        //Check if Places are set
                                        if (config.places.length > 0) {
                                            var LocationsWithDistance = [];
                                            var currentLocation = new GeoPoint(entry.location.latitude, entry.location.longitude);

                                            for (var i = 0; i < config.places.length; i++) {
                                                var distanceObj = {
                                                    "name": config.places[i].name,
                                                    "distance_in_meter": 0,
                                                    "distance_in_km": 0,
                                                    "distance_in_miles": 0
                                                }
                                                var LocationCoordinates = new GeoPoint(parseFloat(config.places[i].lat), parseFloat(config.places[i].lon));
                                                distanceObj.distance_in_meter = parseInt((currentLocation.distanceTo(LocationCoordinates, true) * 1000).toString().split(".")[0]);
                                                distanceObj.distance_in_km = parseFloat((currentLocation.distanceTo(LocationCoordinates, true)).toFixed(2));
                                                distanceObj.distance_in_miles = parseFloat(((currentLocation.distanceTo(LocationCoordinates, true) * 1000 ) / 1609).toFixed(2));
                                                LocationsWithDistance.push(distanceObj);
                                                Distances.push(distanceObj);
                                            }

                                            const smallestDistanceValue = LocationsWithDistance.reduce((acc, loc) => acc.distance_in_meter < loc.distance_in_meter ? acc : loc);
                                            if (smallestDistanceValue.distance_in_meter < config.distanceInMeter) {
                                                CurrentPlace = smallestDistanceValue.name;
                                            } else {
                                                CurrentPlace = "UNKNOWN";
                                            }
                                        } else {
                                            Distances = "<NO PLACES DEFINDED>";
                                            CurrentPlace = "<NO PLACES DEFINDED>";
                                        }

                                        //Build Maps URL's
                                        var OSMUrl = "https://www.openstreetmap.org/index.html?lat=" + entry.location.latitude + "&lon=" + entry.location.longitude + "&mlat=" + entry.location.latitude + "&mlon=" + entry.location.longitude + "&zoom=15&layers=M";
                                        var GoogleMapsUrl = "https://www.google.com/maps/place/" + entry.location.latitude + "+" + entry.location.longitude + "/@" + entry.location.latitude + "," + entry.location.longitude + ",15z";

                                        var NewDeviceEntryWithLocationInfo = {
                                            "modelName": entry.deviceDisplayName,
                                            "modelImageLink_Small": deviceImageUrlSmall,
                                            "modelImageLink_Medium": deviceImageUrlMedium,
                                            "modelImageLink_Large": deviceImageUrlLarge,
                                            "deviceID": entry.id,
                                            "displayName": entry.name,
                                            "batteryLevel": Math.round(entry.batteryLevel * 100),
                                            "batteryState": entry.batteryStatus,
                                            "locationInfo": {
                                                "distances": Distances,
                                                "altitude": entry.location.altitude,
                                                "latitude": entry.location.latitude,
                                                "longitude": entry.location.longitude,
                                                "isInaccurate": entry.location.isInaccurate,
                                                "isOld": entry.location.isOld,
                                                "positionType": entry.location.positionType,
                                                "horizontalAccuracy": entry.location.horizontalAccuracy,
                                                "verticalAccuracy": entry.location.verticalAccuracy,
                                                "currentPlace": CurrentPlace,
                                                "currentAddress": null,
                                                "osmUrl": OSMUrl,
                                                "googleUrl": GoogleMapsUrl,
                                                "locationTimeStamp": moment(new Date(entry.location.timeStamp)).tz(RED.nodes.getNode(config.account).timezone).format(RED.nodes.getNode(config.account).timeformat)
                                            },
                                            "refreshTimeStamp": moment(new Date()).tz(RED.nodes.getNode(config.account).timezone).format(RED.nodes.getNode(config.account).timeformat),
                                        };
                                        //Add Entry with LocationInfo-Object
                                        devices[entry.modelDisplayName].push(NewDeviceEntryWithLocationInfo);
                                    }
                                });
                                rtn({ "status": true, "code": 0, "data": devices });
                            } else {
                                rtn({ "status": false, "code": res.statusCode, "message": res.statusMessage, "data": null });
                            }

                        });
                });

                //Build Default Payload
                msg.payload = {};

                node.status({ fill: "blue", shape: "dot", text: "Fetching Devices..." });

                //Wait for Device-Request
                var DeviceRequestResult = await DeviceRequest;

                console.log(DeviceRequestResult);

                if (DeviceRequestResult.status) {
                    msg.payload = DeviceRequestResult.data;
                    var DeviceCounter = 0;
                    for (var prop in DeviceRequestResult.data) {
                        DeviceCounter += DeviceRequestResult.data[prop].length;
                    }
                    node.status({ fill: "green", shape: "dot", text: DeviceCounter + " devices found" });

                    try {
                        for (var item in msg.payload) {
                            for (var device in msg.payload[item]) {
                                if (msg.payload[item][device].locationInfo === undefined || msg.payload[item][device].locationInfo === null) {
                                    continue;
                                } else {

                                    //Build Address-Crawl URL's
                                    var GeolocationUrlArray = [

                                        {id:"osm", url:`https://nominatim.openstreetmap.org/reverse?format=json&accept-language=de-DE&lat=${msg.payload[item][device].locationInfo.latitude}&lon=${msg.payload[item][device].locationInfo.longitude}&zoom=18&addressdetails=1`},
                                        {id:"here", url:`https://revgeocode.search.hereapi.com/v1/revgeocode?at=${msg.payload[item][device].locationInfo.latitude.toFixed(6)},${msg.payload[item][device].locationInfo.longitude.toFixed(6)}&apiKey=${config.geoApiKey}`},
                                        {id:"bing", url:`https://dev.virtualearth.net/REST/v1/Locations/${msg.payload[item][device].locationInfo.latitude.toFixed(6)},${msg.payload[item][device].locationInfo.longitude.toFixed(6)}?incl=ciso2&inclnb=1&key=${config.geoApiKey}`},
                                        {id:"google", url:`https://maps.googleapis.com/maps/api/geocode/json?latlng=${msg.payload[item][device].locationInfo.latitude},${msg.payload[item][device].locationInfo.longitude}&language=de&key=${config.geoApiKey}`},
                                        {id:"geoapify", url:`https://api.geoapify.com/v1/geocode/reverse?lat=${msg.payload[item][device].locationInfo.latitude}&lon=${msg.payload[item][device].locationInfo.longitude}&apiKey=${config.geoApiKey}`},
                                        {id:"locationiq_eu", url:`https://eu1.locationiq.com/v1/reverse?key=${config.geoApiKey}&lat=${msg.payload[item][device].locationInfo.latitude}&lon=${msg.payload[item][device].locationInfo.longitude}&format=json`},
                                        {id:"locationiq_usa", url:`https://us1.locationiq.com/v1/reverse?key=${config.geoApiKey}&lat=${msg.payload[item][device].locationInfo.latitude}&lon=${msg.payload[item][device].locationInfo.longitude}&format=json`},
                                        {id:"positionstack", url:`http://api.positionstack.com/v1/reverse?access_key=${config.geoApiKey}&query=${msg.payload[item][device].locationInfo.latitude},${msg.payload[item][device].locationInfo.longitude}&output=json&limit=1`},
                                        {id:"tomtom", url:`https://api.tomtom.com/search/2/reverseGeocode/${msg.payload[item][device].locationInfo.latitude}%2C${msg.payload[item][device].locationInfo.longitude}?key=${config.geoApiKey}&ext=json`},
                                        
                                    ];

                                    //Build Elevation Address-Crawl URL's (We need multible Adresses to bypass Rate Limit or Error 429 )
                                    var ElevationUrlArray = [
                                        
                                        {id:1, url:`https://api.opentopodata.org/v1/eudem25m?locations=${msg.payload[item][device].locationInfo.latitude},${msg.payload[item][device].locationInfo.longitude}`},
                                        {id:2, url:`https://api.open-elevation.com/api/v1/lookup?locations=${msg.payload[item][device].locationInfo.latitude},${msg.payload[item][device].locationInfo.longitude}`}
                                    
                                    ];

                                    var OpenEvaltionAPIUrl = getRandomObject(ElevationUrlArray);

                                    //Crawl Address in Sub-Request
                                    var crawledAddress = new Promise(rtn => {
                                        var usedUrl = GeolocationUrlArray.find((item) => item.id == config.geoAPI);

                                        urllib.request(usedUrl.url, {
                                            method: 'GET',
                                            rejectUnauthorized: false,
                                            dataType: 'json',
                                            timeout: RED.nodes.getNode(config.account).timeout * 1000
                                        },
                                        function(err, data, res) {
                                            if (config.geoAPI === 'osm') {
                                                if (!err && res.statusCode == 200) {
                                                    var CurrentAddress = "";
                                                    if (data.hasOwnProperty('address')) {
                                                        var AddressObject = data.address;
                                                        if (AddressObject.hasOwnProperty('road')) {
                                                            CurrentAddress += AddressObject.road;
                                                            if (AddressObject.hasOwnProperty('house_number')) {
                                                                CurrentAddress += " " + AddressObject.house_number;
                                                            } 
                                                            CurrentAddress += ", ";
                                                        }
                                                        if (AddressObject.hasOwnProperty('postcode')) {
                                                            CurrentAddress += AddressObject.postcode + " ";
                                                        }
                                                        if (AddressObject.hasOwnProperty('village')) {
                                                            CurrentAddress += AddressObject.village;
                                                        } else {
                                                            if (AddressObject.hasOwnProperty('town')) {
                                                                CurrentAddress += AddressObject.town;
                                                            }
                                                        }
                                                    } else {
                                                        CurrentAddress = "Response has no Address Object";
                                                    }
                                                    rtn(CurrentAddress);
                                                }else if(res.statusCode == 401){
                                                    rtn("< API-Key not valid >");
                                                }else {
                                                    rtn(`< ErrorCode ${res.statusCode}>`);
                                                }
                                            }else if (config.geoAPI === 'bing') {
                                                if (!err && res.statusCode == 200) {
                                                    var CurrentAddress = data.resourceSets[0].resources[0].address.formattedAddress;
                                                    rtn(CurrentAddress);
                                                } else {
                                                    if (res.statusCode == 401) {
                                                        rtn("< No valid API-KEY >");
                                                    }else{
                                                        rtn(`< ErrorCode ${res.statusCode}>`);
                                                    }
                                                }
                                            }else if (config.geoAPI  === 'here') {
                                                if (!err && res.statusCode == 200) {
                                                    try {
                                                        var CurrentAddress = data.items[0].address.label;
                                                        rtn(CurrentAddress);
                                                    } catch (e) {
                                                        rtn(`< Error ${e}>`);
                                                    }
                                                }else if(res.statusCode == 401){
                                                    rtn("< API-Key not valid >");
                                                }else {
                                                    rtn(`< ErrorCode ${res.statusCode}>`);
                                                }
                                            }else if (config.geoAPI  === 'google') {
                                                if (!err && res.statusCode == 200) {
                                                    if (data.status == "OK") {
                                                        var CurrentAddress = data.results[0].formatted_address;
                                                        rtn(CurrentAddress);
                                                    } else {
                                                        rtn(`< Error ${data.status}>`);
                                                    }
                                                }else if(res.statusCode == 401){
                                                    rtn("< API-Key not valid >");
                                                }else {
                                                    rtn(`< ErrorCode ${res.statusCode}>`);
                                                }
                                            }else if (config.geoAPI === 'geoapify') {
                                                if (!err && res.statusCode == 200) {
                                                    try {
                                                        var CurrentAddress = data.features[0].properties.formatted;
                                                        rtn(CurrentAddress);
                                                    } catch (e) {
                                                        rtn(`< Error ${e}>`);
                                                    }
                                                }else if(res.statusCode == 401){
                                                    rtn("< API-Key not valid >");
                                                }else {
                                                    rtn(`< ErrorCode ${res.statusCode}>`);
                                                }
                                            }else if (config.geoAPI  === 'locationiq_eu'|| config.geoAPI === 'locationiq_usa') {
                                                if (!err && res.statusCode == 200) {
                                                    try {
                                                        var CurrentAddress = data.display_name;
                                                        rtn(CurrentAddress);
                                                    } catch (e) {
                                                        rtn(`< Error ${e}>`);
                                                    }
                                                }else if(res.statusCode == 401){
                                                    rtn("< API-Key not valid >");
                                                }else {
                                                    rtn(`< ErrorCode ${res.statusCode}>`);
                                                }
                                            } else if (config.geoAPI === 'positionstack') {
                                                if (!err && res.statusCode == 200) {
                                                    try {
                                                        var CurrentAddress = data.data[0].label; 
                                                        rtn(CurrentAddress);
                                                    } catch (e) {
                                                        rtn(`< Error ${e}>`);
                                                    }
                                                }else if(res.statusCode == 401){
                                                    rtn("< API-Key not valid >");
                                                }else {
                                                    rtn(`< ErrorCode ${res.statusCode}>`);
                                                }
                                            } else if (config.geoAPI  === 'tomtom') {
                                                if (!err && res.statusCode == 200) {
                                                    try {
                                                        var CurrentAddress = data.addresses[0].address.freeformAddress;
                                                        rtn(CurrentAddress);
                                                    } catch (e) {
                                                        rtn(`< Error ${e}>`);
                                                    }
                                                }else if(res.statusCode == 401){
                                                    rtn("< API-Key not valid >");
                                                }else {
                                                    rtn(`< ErrorCode ${res.statusCode}>`);
                                                }
                                            }
                                        });
                                    });
                                    msg.payload[item][device].locationInfo.currentAddress = await crawledAddress;


                                    //Crawl Elevevation
                                    var crawledElevation = new Promise(rtn => {
                                        urllib.request(OpenEvaltionAPIUrl.url, {
                                            method: 'GET',
                                            rejectUnauthorized: false,
                                            dataType: 'json',
                                            timeout: RED.nodes.getNode(config.account).timeout * 1000
                                        },
                                        function(err, data, res) {
                                            if (!err && res.statusCode == 200) {
                                                try {
                                                    rtn(parseInt(data.results[0].elevation.toFixed(2)));
                                                } catch (e) {
                                                    node.error('Error: ' + e);
                                                    node.debug('Get Elevation: ' + OpenEvaltionAPIUrl.url);
                                                    rtn("<Error: " + e + ">");
                                                }
                                            } else {
                                                if (err){
                                                    node.error('Error: ' + err);
                                                }else{
                                                    node.error(`Error HTTP-Request-Code: ${res.statusCode}`);
                                                }
                                                rtn("0");
                                            }
                                        });
                                    })
                                    msg.payload[item][device].locationInfo.altitude = await crawledElevation;

                                }
                            };
                        }
                    } catch (e) {
                        node.status({ fill: "red", shape: "dot", text: JSON.stringify(e) });
                    }

                    //Send Data
                    node.send(msg);
                } else {
                    showRequestError(node, DeviceRequestResult);
                }
            }
        });
    }


    function playSound(config) {
        RED.nodes.createNode(this, config);
        var node = this;
        this.credentials = RED.nodes.getNode(config.account);
        var DeviceID = "";

        this.on('input', async function(msg) {

            try {
                if (config.inputtype === "msg") {
                    var DeviceIDObject = eval("msg." + config.deviceid)
                    DeviceID = DeviceIDObject;
                } else {
                    DeviceID = config.deviceid;
                }
            } catch (e) {
                node.status({ fill: "red", shape: "dot", text: "Please use a valid device id" });
            }
            if (!this.credentials || this.credentials.appleid == "" || this.credentials.appleid == undefined || this.credentials.password == "" || this.credentials.password == undefined) {
                node.status({ fill: "red", shape: "dot", text: "A valid Apple ID is required" });
            } else if (config.deviceid == undefined || config.deviceid == "") {
                node.status({ fill: "red", shape: "dot", text: "A DeviceID is required" });
            } else {
                node.status({});
                node.status({ fill: "blue", shape: "dot", text: "Sending..." });

                findMyAction(this.credentials, function(client) {
                        return client.playSound(DeviceID, config.subject);
                    },
                    function(err, data, res) {
                        if (!err && res.statusCode == 200) {
                            msg.payload = { "status": "successfully", "statusCode": 0, "message": "Sound was played successfully" }
                            node.status({ fill: "green", shape: "dot", text: "Successfully" });
                        } else if (res.statusCode == 500) {
                            msg.payload = { "status": "failed", "statusCode": res.statusCode, "message": res.statusMessage }
                            node.status({ fill: "red", shape: "dot", text: "Sending failed. Check your DeviceID" });
                        } else if (StatusTexts[res.statusCode]) {
                            msg.payload = { "status": "failed", "statusCode": res.statusCode, "message": res.statusMessage }
                            showRequestError(node, { code: res.statusCode, message: res.statusMessage });
                        } else {
                            msg.payload = { "status": "failed", "statusCode": res.statusCode, "message": res.statusMessage }
                            node.status({ fill: "red", shape: "dot", text: "Sending failed. ErrorCode: " + res.statusCode });
                        }
                        node.send(msg);
                    }
                );
            }
        })
    }




    function sendMessage(config) {
        RED.nodes.createNode(this, config);
        var node = this;
        this.credentials = RED.nodes.getNode(config.account);
        var DeviceID = "";
        var Text = "";

        this.on('input', async function(msg) {
            try {
                if (config.inputtype === "msg") {
                    var DeviceIDObject = eval("msg." + config.deviceid)
                    DeviceID = DeviceIDObject;
                } else {
                    DeviceID = config.deviceid;
                }
            } catch (e) {
                node.status({ fill: "red", shape: "dot", text: "Please use a valid device id" });
            }
            try {
                if (config.inputtypetext === "msg") {
                    var TextObject = eval("msg." + config.text)
                    Text = TextObject;
                } else {
                    Text = config.text;
                }
            } catch (e) {
                node.status({ fill: "red", shape: "dot", text: "Please use a valid device id" });
            }

            if (!this.credentials || this.credentials.appleid == "" || this.credentials.appleid == undefined || this.credentials.password == "" || this.credentials.password == undefined) {
                node.status({ fill: "red", shape: "dot", text: "A valid Apple ID is required" });
            } else if (config.deviceid == undefined || config.deviceid == "") {
                node.status({ fill: "red", shape: "dot", text: "A device is required" });
            } else if (config.text == undefined || config.text == "") {
                node.status({ fill: "red", shape: "dot", text: "A message is required" });
            } else {
                node.status({});
                node.status({ fill: "blue", shape: "dot", text: "Sending..." });

                findMyAction(this.credentials, function(client) {
                        return client.sendMessage(DeviceID, { subject: config.subject, text: Text, sound: config.playsound });
                    },
                    function(err, data, res) {
                        if (!err && res.statusCode == 200) {
                            msg.payload = { "status": "successfully", "statusCode": 0, "message": "Message was send successfully" }
                            node.status({ fill: "green", shape: "dot", text: "Successfully" });
                        } else if (res.statusCode == 500) {
                            msg.payload = { "status": "failed", "statusCode": res.statusCode, "message": res.statusMessage }
                            node.status({ fill: "red", shape: "dot", text: "Sending failed. Check your DeviceID" });
                        } else if (StatusTexts[res.statusCode]) {
                            msg.payload = { "status": "failed", "statusCode": res.statusCode, "message": res.statusMessage }
                            showRequestError(node, { code: res.statusCode, message: res.statusMessage });
                        } else {
                            msg.payload = { "status": "failed", "statusCode": res.statusCode, "message": res.statusMessage }
                            node.status({ fill: "red", shape: "dot", text: "Sending failed. ErrorCode: " + res.statusCode });
                        }
                        node.send(msg);
                    }
                );
            }
        })
    }


    function getAccountNode(req, res) {
        var account = RED.nodes.getNode(req.params.id);
        if (!account || !account.client) {
            res.status(404).json({ status: "not_deployed", message: "Deploy the Apple account first, then sign in." });
            return null;
        }
        return account;
    }

    function sendStatus(res, account, extra) {
        res.json(Object.assign({}, account.client.getStatus(), extra || {}));
    }

    function sendError(res, account, err) {
        res.status(400).json(Object.assign({}, account.client.getStatus(), { message: err.message, errorCode: err.code || null }));
    }

    RED.httpAdmin.get('/apple-find-me-account/:id/status', RED.auth.needsPermission('apple-find-me-account.read'), function(req, res) {
        var account = getAccountNode(req, res);
        if (account) {
            sendStatus(res, account);
        }
    });

    RED.httpAdmin.post('/apple-find-me-account/:id/login', RED.auth.needsPermission('apple-find-me-account.write'), function(req, res) {
        var account = getAccountNode(req, res);
        if (!account) return;
        account.client.authenticate().then(
            function() { sendStatus(res, account); },
            function(err) { sendError(res, account, err); }
        );
    });

    RED.httpAdmin.post('/apple-find-me-account/:id/sms', RED.auth.needsPermission('apple-find-me-account.write'), function(req, res) {
        var account = getAccountNode(req, res);
        if (!account) return;
        account.client.requestSmsCode().then(
            function(phone) { sendStatus(res, account, { message: "Code sent by SMS" + (phone ? " to " + phone : "") }); },
            function(err) { sendError(res, account, err); }
        );
    });

    RED.httpAdmin.use('/apple-find-me-account/:id/verify', bodyParser.json());
    RED.httpAdmin.post('/apple-find-me-account/:id/verify', RED.auth.needsPermission('apple-find-me-account.write'), function(req, res) {
        var account = getAccountNode(req, res);
        if (!account) return;
        account.client.verifyCode(req.body && req.body.code).then(
            function() { sendStatus(res, account); },
            function(err) { sendError(res, account, err); }
        );
    });

    RED.nodes.registerType("apple-find-me-account", AppleFindMeAccount, {
        credentials: {
            appleid: { type: "text" },
            password: { type: "password" }
        }
    });

    RED.nodes.registerType("apple-find-me", checkICloudWithInvervall);
    RED.nodes.registerType("apple-find-me-with-payload", checkICloudWithPayload);
    RED.nodes.registerType("apple-find-me-playsound", playSound);
    RED.nodes.registerType("apple-find-me-sendmessage", sendMessage);
}