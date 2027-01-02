// Skyline and sun for one listing (the block #lvSky in the listing's Location
// section). Loaded by app.js _lvSkyWatch only when a listing qualifies and the
// section comes near; nothing else on the site uses it.
//
// What it may claim. It knows the shape of the land, not trees, buildings or
// windows, so it never decides on its own that a home has a view:
//   1. states(view): the MLS entry itself must list a mountain or long range view.
//   2. terrain: the land must be open to ridges 4 km or more away.
//   3. Sun times are worked out at the pin and 80 m around it. Map pins are often
//      a little off; when those points disagree by more than 30 minutes no time
//      is given, and a time that is given is rounded to a quarter hour.
// A listing that fails 1 or 2 shows nothing. test/sunview.test.mjs holds the rules.
//
// Elevation: public Terrain Tiles (terrarium PNG) on AWS Open Data. Sharp tiles
// near the home, coarser ones farther out: about 20 small files.
(function(root){
  'use strict';
  var R = 6371008.8, BEND = 1.17 * 2 * R, RAD = Math.PI / 180, EYE = 4; // metres; light bends over the curve
  var TILES = 'https://s3.amazonaws.com/elevation-tiles-prod/terrarium/';
  var LOD = [[13, 2500], [11, 13000], [9, 65000]];           // [tile zoom, out to metres]
  var BANDS = [1500, 4000, 9000, 18000, 36000, 65000];       // ridge layers, near to far
  var NEAR = 40, N = 720;                                     // first sample; directions (every half degree)
  // Named summits from the USGS Geographic Names Information System, each snapped
  // to the local high point in the elevation data: name, latitude, longitude, metres.
  var PEAKS = (
    'Black Mountain,34.6133,-84.2052,1101|Springer Mountain,34.6266,-84.1936,1150|Ball Mountain,34.63,-84.1846,1112|Gooch Mountain,34.6511,-84.0384,1013|Locust Mountain,34.652,-84.2203,1039|Sassafras Mountain,34.6528,-84.094,1022|' +
    'Hawk Mountain,34.6613,-84.1407,1092|Rand Knob,34.6664,-84.233,1014|Greasy Mountain,34.6701,-84.1225,1040|Buzzard Roost,34.6706,-84.2423,1024|Black Mountain,34.6749,-84.0058,1139|High House,34.6768,-84.2365,1040|' +
    'Steel Trap Knob,34.6811,-83.9951,1075|Frozen Knob,34.6828,-84.1194,1045|Big Cedar Mountain,34.689,-83.9924,1136|Rocky Mountain,34.702,-83.8313,1070|Turniptown Mountain,34.7056,-84.3714,1100|Big John Dick Mountain,34.7096,-84.1901,1005|' +
    'Adams Bald,34.7099,-83.8307,1098|Baker Mountain,34.7124,-83.9858,1086|Stover Mountain,34.7147,-84.3556,1158|Hogpen Mountain,34.7155,-83.8962,1041|Cedar Mountain,34.7158,-83.9309,1062|Wildcat Mountain,34.7172,-83.8382,1150|' +
    'Little John Dick Mountain,34.7178,-84.1877,1004|Cowrock,34.722,-83.8568,1170|Rocky Mountain,34.7226,-83.9302,1080|Burnett Field Mountain,34.7237,-83.9663,1059|Corbin Horse Stamp,34.7251,-83.875,1151|Wolfpen Stamp,34.7254,-83.8423,1120|' +
    'Wolfpen Mountain,34.7271,-84.322,1076|Rocky Mountain,34.7276,-83.9965,1154|Columbia Top,34.7293,-84.3522,1041|Levelland Mountain,34.7322,-83.9031,1184|Tickanetley Bald,34.7339,-84.3395,1222|Turkey Stamp,34.7344,-83.9515,1154|' +
    'Double Poplar Top,34.7384,-83.8526,1059|Blood Mountain,34.7398,-83.9371,1355|Strawberry Top,34.7403,-83.8296,1127|Rich Mountain,34.7434,-84.3432,1234|Poor Mountain,34.7465,-83.8262,1105|Little Bald Mountain,34.7468,-84.3323,1211|' +
    'Aaron Mountain,34.7471,-84.3697,1029|Slaughter Mountain,34.748,-83.9501,1324|Big Bald Mountain,34.7516,-84.3202,1236|Joel Mountain,34.7519,-84.2976,1026|Horsepen Mountain,34.7584,-84.3062,1089|Cold Mountain,34.7615,-84.3415,1171|' +
    'Wildcat Knob,34.7683,-83.9573,1214|Sheep Rock Top,34.7688,-83.8286,1086|Sheriff Knob,34.7702,-83.934,1036|Hickory Knob,34.7764,-83.6875,1030|Chimney Mountain,34.7787,-83.6545,1033|Coosa Bald,34.779,-83.9635,1299|' +
    'Licklog Mountain,34.7843,-84.1311,1059|Buckeye Knob,34.7872,-83.9982,1161|Buck Knob,34.7911,-84.0267,1079|West Wildcat Knob,34.7914,-84.0343,1073|Picketts Knob,34.7934,-83.9893,1042|Rocky Mountain,34.7951,-84.322,1051|' +
    'Rhodes Mountain,34.7959,-84.1239,1034|Rocky Mountain,34.7984,-83.7304,1223|Clements Mountain,34.7993,-84.0579,1062|Parke Knob,34.7998,-84.0782,1100|Akin Mountain,34.8004,-84.0494,1076|Payne Knob,34.8013,-84.0936,1039|' +
    'Tray Mountain,34.8015,-83.6841,1341|Gregory Knob,34.8015,-84.1012,1028|Horsetrough Mountain,34.8021,-83.8121,1232|Fish Knob,34.8035,-84.0679,1017|Brier Creek Bald,34.8075,-83.6995,1273|Baker Knob,34.8103,-83.6456,1079|' +
    'Blue Mountain,34.8125,-83.7551,1223|Spaniards Knob,34.8159,-83.7785,1224|High Point,34.8196,-83.6889,1093|Jacks Knob,34.8247,-83.795,1160|Eagle Knob,34.8303,-83.7956,1087|Brookshire Top,34.8385,-83.795,1076|' +
    'Henry Knob,34.8452,-83.7943,1069|Glassy Mountain,34.8455,-83.4997,1047|Nell Knob,34.8475,-83.683,1054|High Top,34.8478,-83.669,1167|Round Top,34.848,-83.6617,1201|Spaniard Mountain,34.8492,-83.7538,1157|' +
    'Steedly Mountain,34.8514,-83.7888,1043|Cedar Mountain,34.8565,-83.8485,1048|Rocky Mountain,34.8638,-83.8087,1389|Glassy Knob,34.8709,-83.775,1102|Chimneytop Mountain,34.8734,-83.8286,1310|Brasstown Bald,34.8745,-83.8111,1456|' +
    'Stillhouse Knob,34.8754,-83.7019,1028|Towns Mountain,34.8762,-83.6205,1036|Rattlesnake Knob,34.8768,-83.6854,1076|Milksick Cove Knob,34.8768,-83.6954,1038|Double Spring Knob,34.8785,-83.6569,1301|Round Top,34.8821,-83.7469,1051|' +
    'Buzzard Knob,34.8827,-83.6717,1173|Thunder-Struck Mountain,34.8835,-83.8921,1024|Little Bald Mountain,34.8847,-83.8083,1350|Blue Rock,34.8852,-83.9,1017|Fall Branch Knob,34.8878,-83.6775,1115|Wolfstake Knob,34.8914,-83.6449,1190|' +
    'Almond Bald,34.8965,-83.44,1079|Chimney Top,34.899,-83.8063,1289|Blackrock Mountain,34.9035,-83.4204,1106|Old Rocky Knob,34.9072,-83.7946,1136|Raven Knob,34.9103,-83.3593,1012|Rocky Knob,34.9106,-83.371,1007|' +
    'Snake Knob,34.9114,-83.6284,1028|Little Bald Knob,34.9131,-83.6041,1053|Double Knob,34.9139,-83.8193,1224|Rock Mountain,34.9148,-83.3442,1122|Hullander Knobs,34.919,-83.9086,1018|Cedar Cliff Knob,34.9286,-83.5636,1010|' +
    'Blacks Creek Knob,34.9303,-83.3438,1131|Buzzard Knob,34.9334,-83.6024,1135|Rattlesnake Knob,34.9353,-83.3459,1140|Oakey Mountain,34.9376,-83.3565,1169|Poplar Knob,34.9396,-83.9319,1050|Double Knob,34.941,-83.326,1126|' +
    'Ravencliff Knob,34.9429,-83.9158,1115|Double Knob,34.9449,-83.4588,1073|Penson Knob,34.9494,-83.4417,1151|Rocky Knob,34.9494,-83.8173,1012|Black Mountain,34.9497,-83.5804,1062|Flat Top,34.9517,-83.3164,1254|' +
    'As Knob,34.9539,-83.5931,1053|Gulf Knob,34.9593,-83.4472,1144|Ledford Mountain,34.9598,-83.431,1056|Bell Knob,34.9598,-83.729,1036|Wolf Knob,34.964,-83.4739,1211|Eagle Mountain,34.9643,-83.6909,1298|' +
    'Chestnut Mountain,34.9649,-83.5237,1183|Ben Mountain,34.9652,-83.3483,1041|Rabun Bald,34.9655,-83.2999,1431|Flint Knob,34.9677,-83.3146,1293|Wheeler Knob,34.9677,-83.5924,1093|Alex Mountain,34.9716,-83.3267,1244|' +
    'Fodderstack,34.9719,-83.2899,1215|Newt Knob,34.9733,-83.5704,1107|Mayapple Knob,34.9753,-83.6563,1239|Rattlesnake Knob,34.9759,-83.6442,1220|Sassafras Knob,34.9764,-83.6666,1254|Skut Knob,34.9775,-83.6789,1202|' +
    'Hightower Bald,34.9846,-83.6202,1388|Dicks Knob,34.9851,-83.522,1409|Diggins Knob,34.9863,-83.5811,1155|Drip Nose Mountain,34.9885,-83.1358,1006|Rich Knob,34.9899,-83.6024,1259|Rocky Knob,34.9908,-83.4159,1007|' +
    'Fork Mountain,34.9927,-83.0805,1002|Redside Mountain,34.9936,-83.1248,1058|Sharp Top,34.9958,-83.5938,1323|Glade Mountain,34.9981,-83.1344,1114|Ridgepole Mountain,34.9986,-83.4863,1538|Little Bald,34.9986,-83.5224,1537|' +
    'Pine Knob,34.9989,-83.6298,1111|Kinley Mountain,35.0015,-83.3404,1051|Courthouse Bald,35.0031,-83.5848,1431|Osage Mountain,35.0048,-83.2851,1274|Little Ridgepole Mountain,35.0144,-83.4791,1474|Brushy Mountain,35.0161,-83.5776,1468|' +
    'High Knob,35.0164,-83.4218,1191|Tater Hill,35.0175,-83.3315,1063|Big Scaly,35.018,-83.5344,1550|Ellicott Mountain,35.0183,-83.074,1137|Rockhouse Knob,35.02,-83.4352,1172|Rich Knob,35.0223,-83.4286,1216|' +
    'Pickens Nose,35.0225,-83.4582,1491|Big Laurel,35.0279,-83.5687,1480|Round Mountain,35.0279,-83.0383,1129|Grassy Knob,35.0285,-83.0263,1040|Bull Pen Mountain,35.0293,-83.1248,1018|Hannah Mountain,35.0293,-83.4053,1013|' +
    'Little Scaly,35.031,-83.2563,1278|Doubletop Mountain,35.0315,-83.4228,1213|Chinquapin Mountain,35.0332,-83.2494,1280|Pinnacle Mountain,35.0338,-82.7416,1044|Standing Indian,35.0352,-83.5378,1673|Satulah Mountain,35.036,-83.1921,1383|' +
    'Horseshoe Mountain,35.0366,-83.2288,1193|Rich Mountain,35.0366,-83.1691,1091|Steeltrap Knob,35.0369,-83.4839,1490|Flat Mountain,35.0369,-83.0465,1200|Scaly Mountain,35.0372,-83.2851,1466|Fodderstack Mountain,35.0372,-83.1818,1298|' +
    'Brushy Face,35.0374,-83.2154,1302|Turkey Knob,35.0386,-83.3394,1158|Bearpen Mountain,35.0408,-83.4733,1549|Angelico Mountain,35.0408,-84.2883,1024|Little Yellow Mountain,35.0417,-83.2189,1305|Snakeden Knob,35.0417,-83.4352,1030|' +
    'Rock Mountain,35.0433,-82.7732,1014|Buck Knob,35.0448,-83.3349,1186|Yellow Mountain,35.0467,-83.5625,1535|Jacks Knob,35.0473,-83.11,1049|Frog Mountain,35.0476,-83.5337,1505|Fork Mountain,35.0478,-83.2656,1381|' +
    'Yellow Bald,35.0501,-83.4836,1597|Pack Mountain,35.0501,-84.2863,1050|Hickorynut Mountain,35.0504,-82.766,1061|Terrapin Mountain,35.0518,-83.0911,1363|Albert Mountain,35.0526,-83.4777,1590|Waddle Mountain,35.0526,-83.0293,1152|' +
    'Bearpen Mountain,35.0543,-83.1035,1152|Piney Top,35.0546,-83.7023,1129|Blackrock Mountain,35.0549,-83.1509,1327|Pinnacle Mountain,35.0571,-83.4784,1541|Big Dog Mountain,35.0602,-83.2429,1326|Peggy Knob,35.0608,-83.2868,1300|' +
    'The Pinnacle,35.063,-83.6751,1340|Sassafras Mountain,35.0653,-82.7773,1082|Little Pinnacle,35.0658,-83.4657,1300|Buck Knob,35.0661,-83.0297,1210|Riley Knob,35.0678,-83.6181,1368|Boteler Peak,35.0684,-83.6583,1522|' +
    'Rector Knob,35.0695,-83.2968,1174|Kimsey Bald,35.0712,-83.567,1522|Sanders Knob,35.074,-83.441,1056|Bee Tree Knob,35.0754,-83.5419,1296|Carrol Knob,35.0768,-83.4561,1110|Rockyface Mountain,35.0782,-83.4746,1206|' +
    'Little Terrapin Mountain,35.0796,-83.0822,1233|Rocky Knobs,35.0807,-82.9778,1153|Whiteside Mountain,35.0816,-83.1382,1502|Jones Knob,35.0816,-83.2951,1410|Doe Knob,35.0821,-83.6013,1365|Pine Mountain,35.0827,-83.5392,1312|' +
    'Sassafras Mountain,35.0833,-83.0359,1335|Indian Camp Mountain,35.0855,-82.7925,1033|Whiterock Mountain,35.0858,-83.305,1374|Burnt Mountain,35.0869,-82.8206,1013|Milksick Knob,35.0883,-83.5848,1393|The Pinnacle,35.0892,-83.3579,1028|' +
    'Runaway Knob,35.0894,-83.5186,1368|Battered Rock Mountain,35.0911,-82.6836,1002|Chimney Knob,35.0914,-83.4691,1069|Black Mountain,35.092,-83.4472,1125|Little Fishhawk Mountain,35.0922,-83.3061,1415|Rainy Knobs,35.0942,-83.0012,1162|' +
    'Dolves Mountain,35.0945,-82.7272,1010|Bearpen Mountain,35.0953,-83.0215,1208|Slick Rock,35.0953,-83.2841,1181|Rich Mountain,35.0956,-83.2326,1290|Coldbranch Mountain,35.0967,-82.6747,1019|Keener Mountain,35.0973,-83.2487,1281|' +
    'Fishhawk Mountain,35.0981,-83.3116,1444|Julie High Top,35.1001,-83.8121,1027|Chimneytop Mountain,35.1015,-83.0647,1403|Bell Knob,35.1018,-83.6058,1278|Pigpen Knob,35.1026,-83.7956,1125|Buck Knob,35.1032,-83.5241,1292|' +
    'Henderson Mountain,35.1068,-83.2947,1111|Nix Mountain,35.1071,-83.0448,1205|Shortoff Mountain,35.1077,-83.1818,1526|Tater Hill,35.1094,-83.3232,1282|Angel Mountain,35.1102,-83.5673,1290|Rocky Mountain,35.1105,-83.0709,1337|' +
    'Cole Mountain,35.1108,-83.1979,1422|Rocky Top,35.1111,-83.7441,1232|Round Mountain,35.113,-83.2161,1392|Rocky Cove Knob,35.1139,-83.5392,1378|Panther Mountain,35.1158,-83.2257,1405|Rattlesnake Knob,35.1158,-83.5605,1362|' +
    'Buzzard Knob,35.1158,-83.5914,1319|Goat Knob,35.1167,-83.1801,1418|Chestnut Stomp Knob,35.1172,-83.7665,1342|Lamb Mountain,35.1175,-83.2638,1006|Shortoff Knob,35.1189,-83.8657,1248|Blaine Knob,35.1198,-83.453,1015|' +
    'Everett Mountain,35.12,-83.2553,1054|Fender Knob,35.1234,-83.7771,1214|Little Clay Knob,35.124,-83.6799,1274|Ammons Knob,35.1251,-83.337,1169|Big Peachtree Bald,35.1279,-83.8647,1273|Panther Knob,35.1285,-83.5567,1409|' +
    'Dills Knob,35.1285,-83.2978,1059|Thorn Mountain,35.1293,-83.5742,1445|Matlock Bald,35.1296,-83.7462,1528|Tin Cup Knob,35.1304,-83.6326,1147|Toxaway Mountain,35.1321,-82.9833,1457|Dobson Mountain,35.1324,-83.0266,1218|' +
    'Sheep Knob,35.1327,-83.5502,1446|Houston Knob,35.1332,-83.2628,1159|Dobson Mountain,35.1335,-83.4595,1091|Potrock Bald,35.1349,-83.7349,1589|Little Sheep Cliff,35.1352,-83.0966,1424|Yellow Mountain,35.1358,-83.1914,1560|' +
    'Bald Rock Mountain,35.1375,-83.0338,1289|Little Rich Mountain,35.1377,-82.5981,1014|Hogback Mountain,35.1389,-83.0136,1380|Big Stamp,35.1389,-83.8186,1350|Siler Bald,35.1394,-83.5773,1587|Cowrock Mountain,35.1405,-83.0534,1284|' +
    'Rocky Mountain,35.1425,-82.9116,1074|Signal Bald,35.145,-83.7266,1607|Black Rock Mountain,35.1459,-83.2034,1497|Chestnut Knob,35.147,-83.6024,1406|Jarrett Knob,35.1478,-83.6315,1334|Ravenrock Mountain,35.1481,-82.984,1324|' +
    'Whiteoak Knob,35.1487,-83.795,1305|Buck Water Mountain,35.1492,-83.2353,1368|Milksick Knob,35.1518,-83.509,1147|Beal Knob,35.154,-83.7654,1369|Laurel Knob,35.1543,-83.0551,1370|Clay Knob,35.1554,-83.7143,1485|' +
    'Hogback Mountain,35.1574,-83.2237,1501|Little Panthertail Mountain,35.1577,-82.9562,1180|Little Hogback Mountain,35.1588,-83.2178,1500|Weatherman Bald,35.1605,-83.7452,1512|Higdon Mountain,35.163,-83.2752,1218|Bear Mountain,35.1647,-83.0812,1408|' +
    'Panthertail Mountain,35.165,-82.9751,1369|Cold Mountain,35.1661,-82.9861,1408|Glassyrock Mountain,35.1683,-83.1014,1407|Will High Top,35.1689,-83.9982,1021|Rough Knob,35.1695,-83.2745,1206|Cedar Knob,35.1697,-83.258,1252|' +
    'Rough Mountain,35.17,-83.1993,1412|Owen Mountain,35.1706,-83.1193,1291|Jarrett Bald,35.1711,-83.6212,1486|Big Mountain,35.1725,-83.1924,1408|Big Pisgah Mountain,35.1725,-82.9703,1343|Wine Spring Bald,35.1731,-83.5807,1663|' +
    'Blackrock Mountain,35.1731,-83.0273,1375|Peak Knob,35.1742,-83.2642,1270|Shelton Pisgah Mountain,35.1756,-82.9878,1357|Grindstone Knob,35.1756,-83.2494,1265|Snowbird Mountain,35.1759,-83.2244,1386|Rich Mountain,35.1768,-82.6816,1153|' +
    'Goat Bald,35.1798,-83.6072,1497|Wayah Bald,35.1804,-83.5608,1628|Peak Knob,35.1843,-83.1124,1366|Kennedy Top,35.1855,-83.7517,1279|Wildcat Knob,35.1874,-83.486,1089|Rocky Bald,35.1877,-83.5972,1626|' +
    'Bruce Knob,35.1897,-83.4513,1006|Rich Knob,35.1905,-83.7115,1285|Trimont Mountain,35.1905,-83.4259,1008|Grassy Knob,35.193,-83.4321,1028|Shoal Mountain,35.195,-83.1433,1270|Old Rocky Mountain,35.1953,-83.2274,1464|' +
    'Rocky Knob,35.1964,-83.9725,1170|Wilkes Knob,35.1978,-83.4733,1155|Chestnut Mountain,35.1981,-83.1251,1318|Little Rocky Mountain,35.1992,-83.2412,1215|Round Mountain,35.1998,-82.9689,1287|Hanging Dog Mountain,35.2026,-83.9725,1236|' +
    'Fox Knob,35.2026,-83.042,1200|Buck Knob,35.2031,-83.2038,1414|Onion Mountain,35.2045,-83.2951,1148|Hickory Knob,35.2076,-83.2752,1045|Lambert Mountain,35.2079,-83.6744,1267|Wolf Knob,35.2085,-83.2165,1460|' +
    'The Pinnacle,35.2085,-82.96,1262|Bracken Mountain,35.2096,-82.9064,1084|Turner Top,35.2099,-84.1778,1003|Bear Knob,35.2107,-83.074,1338|Big Knob,35.2121,-83.0633,1320|Hughes Knob,35.2127,-83.1928,1311|' +
    'Pilot Mountain,35.2127,-83.1368,1230|Radford Top,35.2138,-84.07,1086|Goat Knob,35.2152,-83.029,1082|Revels Mountain,35.2152,-82.81,1031|Beech Cove Knob,35.2166,-83.6394,1140|Deerlick Knob,35.2174,-83.2927,1128|' +
    'Buzzard Roost,35.2177,-83.9673,1256|Beetree Knob,35.2188,-83.0396,1062|Three Forks Mountain,35.2194,-82.8319,1149|Snowbird Top,35.2197,-83.9546,1178|Hickory Knob,35.22,-83.7067,1366|Eagle Knob,35.2214,-83.2185,1378|' +
    'Joe Top,35.2216,-84.1726,1033|Stone Mountain,35.2225,-82.5714,1101|Lizzie Mountain,35.2233,-83.1038,1209|Bell Coney Mountain,35.2244,-83.0925,1329|Bear Knob,35.2256,-83.9776,1236|Roper Knob,35.2261,-83.5313,1123|' +
    'Tarkiln Mountain,35.2275,-82.8227,1088|Prickly Ash Mountain,35.2278,-83.1526,1098|Bald Rock,35.2281,-82.9332,1290|London Bald,35.2284,-83.6947,1400|Rocky Knob,35.2284,-84.0562,1290|Rocky Spring Top,35.2284,-83.9258,1173|' +
    'Burningtown Bald,35.2289,-83.5605,1560|Snaggy Mountain,35.2292,-82.5178,1030|Turkey Knob,35.2295,-83.2683,1369|Corbin Knob,35.2298,-83.2831,1344|Pine Knob,35.2298,-83.2089,1244|The Pinnacle,35.2298,-82.5394,1147|' +
    'Wildes Knob,35.2315,-83.523,1206|Jane Knob,35.232,-83.3023,1035|Sassafras Knob,35.2331,-82.9415,1345|Old Mattie Top,35.2331,-83.8931,1134|Piercy Bald,35.234,-83.6913,1351|Brown Mountain,35.234,-83.1746,1185|' +
    'High Peak,35.2351,-83.772,1162|High Top,35.2354,-83.1069,1142|Copper Ridge Bald,35.2362,-83.5598,1598|Kagle Mountain,35.2373,-82.7952,1190|Fork Mountain,35.2376,-83.6353,1081|Poplar Spring Top,35.2379,-83.9024,1144|' +
    'Tipton Knob,35.2385,-84.072,1122|Moss Knob,35.2387,-83.2244,1334|Kirby Knob,35.2393,-83.2432,1356|Flat Knob,35.2396,-83.5412,1443|Hazelnut Knob,35.2402,-84.1826,1138|Freeman Knob,35.2416,-84.0178,1416|' +
    'McDaniel Bald,35.2418,-84.0064,1415|Rocky Top,35.2418,-84.1304,1224|Hangover Top,35.2427,-84.0291,1390|Tellico Bald,35.2432,-83.5591,1560|Nit Top,35.2444,-84.173,1125|Bald Knob,35.2455,-82.925,1456|' +
    'Little Bald,35.2458,-83.7733,1355|Round Top,35.2458,-84.1592,1126|Otter Mountain,35.246,-83.5838,1324|Cherry Knob,35.2469,-83.1612,1306|Old Billy Top,35.2483,-83.8557,1252|Copper Knob,35.2486,-83.5097,1133|' +
    'Jenks Knob,35.2488,-84.0936,1174|Rattlesnake Knob,35.2491,-83.2958,1096|Hawk Knob,35.25,-84.0411,1300|Beaverdam Bald,35.25,-84.1249,1295|Cedar Cliff Mountain,35.2508,-83.0767,1037|Buck Knob,35.2511,-83.202,1220|' +
    'Rocky Bald,35.2514,-83.5673,1557|Little Bald,35.2516,-84.107,1219|Lyle Knob,35.2516,-83.3631,1054|Turkey Knob,35.255,-83.5327,1251|Rattlesnake Knob,35.2561,-83.6796,1231|Sheep Knob,35.2567,-83.2439,1422|' +
    'Cedar Rock Mountain,35.257,-82.801,1236|Teyahalee Bald,35.2575,-83.7953,1436|Wildcat Knob,35.2584,-83.9299,1167|Charley Knob,35.2595,-82.9765,1268|Chestnut Mountain,35.262,-82.8237,1129|Cantrell Top,35.2626,-84.2334,1103|' +
    'Rocky Face Knob,35.2645,-83.3164,1233|Shope Knob,35.2651,-83.5007,1074|Webster Knob,35.2654,-83.1608,1243|Pantherflat Top,35.2662,-84.0106,1430|Chestnut Knob,35.2676,-82.7767,1170|Jones Knob,35.2682,-83.2673,1267|' +
    'Neddie Knob,35.2687,-83.006,1379|Mouse Knob,35.2732,-83.9766,1314|Pilot Mountain,35.2735,-82.8673,1548|Dillard Top,35.2735,-84.0095,1440|Hornyhead Mountain,35.2758,-83.0616,1315|Waucheesi Mountain,35.276,-84.2183,1124|' +
    'Doubletop Mountain,35.2763,-83.0846,1238|Wesser Bald,35.2769,-83.5773,1403|Sugar Mountain,35.2786,-84.118,1105|Panther Knob,35.2788,-83.1021,1156|Panther Knob,35.2816,-83.3122,1344|Rocky Knob,35.2825,-82.9974,1499|' +
    'Sassafras Knob,35.2836,-82.8673,1503|Panther Knob,35.285,-83.2233,1259|Bench Mountain,35.2864,-83.339,1075|Grassy Top,35.2886,-84.0356,1516|Bee Knobs,35.2886,-83.9649,1448|Little Panther Knob,35.2889,-83.2141,1108|' +
    'Ebb Knob,35.2895,-83.2051,1029|Tanasee Bald,35.2917,-82.9178,1694|Cope Knob,35.292,-83.3171,1369|Lowing Bald,35.2923,-83.6099,1320|Wolf Mountain,35.2931,-82.9452,1503|DeHart Bald,35.2945,-83.5605,1266|' +
    'Beck Knob,35.2948,-83.2257,1046|Rich Mountain,35.2951,-82.9974,1699|Herrin Knob,35.2965,-82.9243,1736|Laurel Top,35.2971,-84.0229,1627|Lark Knob,35.2985,-83.3373,1013|Brown Mountain,35.2993,-83.0808,1097|' +
    'Charley Bald,35.2999,-82.9864,1688|Hench Knob,35.3004,-83.0548,1229|Briertown Mountain,35.301,-83.6418,1123|Corner Knob,35.3013,-83.3229,1316|Big Junction,35.3015,-84.0212,1637|Paint Mountain,35.3027,-83.5934,1128|' +
    'Devils Courthouse,35.3029,-82.8955,1751|Mount Hardy,35.3032,-82.9274,1864|Looking Glass Rock,35.3038,-82.7935,1211|Wolf Knob,35.3041,-83.2343,1037|Hooper Bald,35.3057,-83.9937,1658|Chestnut Bald,35.3069,-82.8889,1826|' +
    'Gage Bald,35.3069,-82.9751,1698|Caler Knob,35.3074,-83.454,1091|Mouse Mountain,35.3083,-83.4115,1166|Hickory Knob,35.3085,-82.7293,1079|Silvermine Bald,35.3097,-82.8827,1820|Haw Knob,35.3097,-84.0267,1666|' +
    'Coontree Mountain,35.3108,-82.765,1058|Parker Knob,35.313,-82.9514,1659|Coward Knob,35.313,-83.1073,1151|Little Haw Knob,35.315,-84.036,1563|Rough Butt Bald,35.3153,-82.9648,1813|Breedlove Mountain,35.3155,-83.5591,1008|' +
    'Little Bald,35.3183,-83.6889,1473|Peaks Bald,35.3195,-83.4159,1396|Hickory Flat Knob,35.3206,-83.0087,1378|Little Sam Knob,35.3209,-82.8965,1789|Horse Knob,35.3209,-82.721,1146|Hooper Knob,35.3211,-83.1396,1133|' +
    'Huckleberry Knob,35.322,-83.9934,1694|Davis Bald,35.3245,-83.4046,1353|South Spring Top,35.3248,-82.8247,1399|Cheoah Bald,35.3256,-83.681,1541|Mica Knob,35.3256,-83.4654,1065|Cedar Top,35.3259,-83.9271,1215|' +
    'Hawkins Knob,35.3259,-83.0537,1141|Spot Knob,35.3268,-82.9638,1767|Beartrap Knob,35.3268,-82.9555,1699|Shepherd Bald,35.3268,-83.3864,1443|Cowee Bald,35.3276,-83.3359,1512|Black Balsam Knob,35.3279,-82.8745,1894|' +
    'Black Mountain,35.3279,-82.7341,1304|Raven Mountain,35.3282,-83.361,1440|Leatherman Knob,35.329,-83.3727,1354|Brasstown Knob,35.329,-83.0867,1305|Little Huckleberry Knob,35.3293,-83.9927,1638|Sam Knob,35.3296,-82.8948,1850|' +
    'Johns Knob,35.331,-84.0301,1496|Green Knob,35.3312,-82.9215,1799|Sharpy Mountain,35.3312,-82.6726,1020|Buckwheat Knob,35.3343,-82.7794,1220|Clawhammer Mountain,35.3349,-82.7427,1261|Parker Knob,35.3354,-83.1227,1277|' +
    'Swim Bald,35.3368,-83.6545,1432|Tennent Mountain,35.3371,-82.869,1846|Rocky Face,35.3377,-83.1619,1087|Moffitt Mountain,35.3391,-83.0695,1367|Rich Mountain,35.3413,-82.7708,1238|Grassy Top,35.3416,-83.6336,1046|' +
    'High Knob,35.3422,-83.0091,1585|Wolf Knob,35.3436,-83.3363,1457|Deep Gap Mountain,35.3441,-83.6827,1117|Grassy Cove Top,35.3486,-82.8642,1840|Reinhart Knob,35.3506,-82.9772,1860|Buck Knob,35.3506,-83.1437,1236|' +
    'Black Mountain,35.3506,-83.2717,1032|Pigpen Flats,35.352,-83.3582,1446|Tyre Knob,35.3528,-83.6157,1140|Chestnut Knob,35.3531,-83.0383,1484|High Top,35.3534,-83.2879,1217|Una Mountain,35.3548,-83.371,1406|' +
    'Coward Bald,35.3553,-83.0705,1578|Strawberry Knob,35.3562,-84.0229,1415|Poundingstone Mountain,35.3564,-82.6898,1057|Green Knob,35.3567,-82.801,1538|Laurel Mountain,35.3578,-82.6967,1130|Robertson Mountain,35.3587,-83.1718,1023|' +
    'Flower Knob,35.3592,-82.8642,1796|Hemlock Knob,35.3598,-84.1029,1223|Piney Ridge Knob,35.3601,-83.1066,1436|Turkey Creek Mountain,35.3601,-84.1259,1065|Choga Butt Knob,35.3612,-83.0283,1466|Birdstand Mountain,35.3615,-82.903,1615|' +
    'Fern Mountain,35.366,-83.1045,1483|Richland Balsam,35.3671,-82.9902,1951|Snaggy Bald,35.3676,-83.0654,1661|Shining Rock,35.3682,-82.8625,1822|Funneltop Mountain,35.3688,-82.7228,1318|Sugarloaf Mountain,35.3699,-83.1214,1392|' +
    'Dog Loser Knob,35.3707,-82.8532,1751|Rich Mountain,35.3707,-82.6998,1206|Old Butt Knob,35.3718,-82.8433,1684|Flats Mountain,35.3718,-84.1074,1184|Lost Knob,35.3724,-83.0434,1664|Stratton Bald,35.3735,-83.9927,1625|' +
    'Doubletop Mountain,35.3752,-83.0984,1667|Stairs Mountain,35.3758,-82.8687,1798|Lone Bald,35.3774,-83.0098,1789|Carver Mountain,35.3788,-83.1643,1081|Cowstamp Mountain,35.3794,-83.3994,1336|Connelly Mountain,35.3808,-83.3651,1227|' +
    'Fry Mountain,35.3814,-83.4146,1368|Old Bald,35.3833,-83.028,1767|High Top,35.3847,-82.916,1598|Rich Mountain,35.385,-83.4297,1326|Ikes Peak,35.385,-84.0538,1158|Hogback Mountain,35.385,-83.6957,1061|' +
    'Hickorynut Knob,35.3853,-83.4046,1420|Wauchecha Bald,35.3864,-83.7726,1335|Beech Knob,35.387,-82.7822,1572|Rock Creek Knob,35.3875,-83.9213,1287|Queen Creek Mountain,35.3875,-82.6713,1100|Hazanet Knob,35.3884,-83.8083,1246|' +
    'Cedar Cliff,35.3884,-83.3445,1032|Cold Spring Knob,35.3906,-82.973,1799|Fryingpan Mountain,35.3934,-82.7746,1618|Baines Mountain,35.3939,-83.4564,1066|Will Knob,35.3945,-83.4372,1128|Rockstack,35.3976,-84.0137,1342|' +
    'Big Bald,35.3981,-82.7626,1609|Black Mountain,35.4032,-82.6871,1191|Laurel Patch Bald,35.4065,-83.0434,1694|Sugarloaf Mountain,35.4065,-82.2685,1209|Little Bald Mountain,35.4071,-82.7454,1607|Rich Gap Mountain,35.4071,-82.7022,1234|' +
    'Johnson Knob,35.4079,-82.7166,1351|Rich Mountain,35.4085,-82.4364,1047|Couch Mountain,35.4096,-82.4574,1013|Cold Mountain,35.4099,-82.8563,1832|Beef Market Top,35.4107,-83.0716,1521|Piney Field Top,35.4107,-82.7942,1412|' +
    'Joe Mountain,35.4119,-83.1317,1059|Big Fodderstack,35.4121,-84.0274,1321|Jackson Line Mountain,35.4133,-83.5004,1002|Tommy Knob,35.4141,-83.7671,1060|Steestachee Bald,35.4155,-83.0448,1741|Double Top,35.4163,-83.2717,1217|' +
    'Stony Mountain,35.4186,-82.2727,1037|Hightop Mountain,35.4189,-82.4323,1087|High Top,35.4205,-83.7754,1150|Cold Spring Knob,35.4219,-83.9725,1071|Grassy Bald,35.4239,-83.0534,1715|Perry Top,35.4242,-83.2192,1546|' +
    'Little Pisgah Mountain,35.4253,-82.7471,1612|Lickstone Bald,35.4256,-82.9717,1732|Mount Pisgah,35.4258,-82.7571,1737|Bald Top Mountain,35.4264,-82.3935,1086|Rich Mountain,35.4275,-83.2638,1286|Rocky Face,35.4298,-83.1478,1416|' +
    'Candler Knob,35.4312,-82.7331,1387|Bank Mountain,35.4337,-82.4045,1128|Welch Top,35.4362,-83.2772,1031|Double Knob,35.4373,-82.6235,1033|Stony Bald,35.4382,-82.7248,1391|Marg Mountain,35.4384,-82.9686,1501|' +
    'Pinnacle Bald,35.439,-83.2003,1641|Carter Top,35.4435,-83.2504,1309|Double Head,35.4435,-82.638,1126|Sheepback Mountain,35.4437,-83.2244,1433|Pinnacle Knob,35.4443,-83.0211,1310|Blackrock Mountain,35.4449,-83.1749,1756|' +
    'Round Knob,35.4488,-82.9384,1327|Pine Mountain,35.4493,-82.6445,1130|Little Fodderstack,35.4502,-84.0161,1137|Yellow Face,35.4507,-83.1505,1840|Turkey Knob,35.4519,-82.3633,1141|Shell Knob,35.4524,-82.7066,1223|' +
    'Beaty Spring Knob,35.4566,-82.948,1486|Saw Mountain,35.4589,-82.7468,1052|Cedar Knob,35.4594,-82.2514,1018|Ferrin Knob,35.4597,-82.673,1224|Bearwallow Mountain,35.4608,-82.3571,1290|Browning Knob,35.463,-83.132,1902|' +
    'Mount Lyn Lowry,35.4636,-83.1104,1898|Waterrock Knob,35.4642,-83.1378,1913|Little Bearwallow Mountain,35.465,-82.3461,1204|Rocky Face Mountain,35.4656,-82.8004,1454|Sugar Top,35.4675,-82.8278,1335|Shumont Mountain,35.4678,-82.2425,1165|' +
    "Sharp Top,35.4678,-83.4575,1035|Green Top,35.4698,-82.6678,1154|Grassy Knob,35.47,-82.6253,1009|Twelve O'Clock Top,35.4706,-82.8004,1458|Young Pisgah Mountain,35.4706,-82.6977,1208|Mine Mountain,35.4714,-83.4908,1048|" +
    'Oldfield Top,35.472,-83.098,1769|Standhill Mountain,35.4728,-82.73,1024|Poison Cove Top,35.4737,-82.8532,1182|Plott Balsam,35.4801,-83.0884,1854|Billy Cove Knob,35.4804,-82.6654,1143|Sheep Knob,35.4809,-83.8245,1170|' +
    'Burntshirt Mountain,35.4809,-82.3303,1074|Little Shuckstack,35.4826,-83.8059,1165|Little Mountain,35.4851,-83.0359,1260|Shuckstack,35.4854,-83.8152,1216|Bee Knob,35.4857,-83.6078,1325|Ratcliff Mountain,35.4863,-82.9267,1330|' +
    'Ferguson Peak,35.4865,-82.364,1095|Browns Knob,35.4871,-82.6757,1057|Welch Bald,35.4882,-83.6291,1477|Kelly Bennett Peak,35.4885,-83.4791,1335|Sheep Wallow Knob,35.4896,-83.9041,1022|Campbell Lick,35.4899,-83.1378,1700|' +
    'Stradley Mountain,35.4899,-82.6599,1125|Tater Knob,35.4907,-82.3561,1002|Rattlesnake Mountain,35.4927,-83.2865,1151|Weed Patch Mountain,35.4966,-82.2256,1041|The Pinnacle,35.4983,-83.7259,1105|Setzer Mountain,35.4994,-83.1378,1668|' +
    'High Rocks,35.4997,-83.6212,1571|Little Pisgah Mountain,35.5002,-82.3327,1342|North Eaglenest Mountain,35.5005,-83.0417,1546|Coburn Knob,35.5025,-83.4643,1450|Pressley Mountain,35.5041,-82.8937,1197|Doubletop Mountain,35.5044,-82.7825,1264|' +
    'Mount Noble,35.5047,-83.3377,1237|Bearwallow Bald,35.5055,-83.6072,1513|Fox Knob,35.5075,-83.3277,1163|Stone Mountain,35.5148,-82.2332,1099|Soco Bald,35.5153,-83.1828,1666|Parson Bald,35.5159,-83.8828,1442|' +
    'Bunches Bald,35.5162,-83.1897,1667|Greer Knob,35.5164,-83.8107,1359|Woodward Knob,35.5167,-83.7167,1193|Mount Glory,35.5173,-83.602,1512|Thompson Knob,35.5198,-82.778,1275|Gregory Bald,35.5206,-83.8653,1508|' +
    'Anderson Mountain,35.5209,-82.8824,1123|Buckhorn Bald,35.5237,-83.51,1485|Barnett Knob,35.5243,-83.236,1419|Brier Lick Knob,35.5243,-83.8252,1377|Hickory Top,35.5257,-83.898,1115|Sassafras Knob,35.5259,-83.453,1425|' +
    'Doe Knob,35.5259,-83.82,1381|Chestnut Mountain,35.5265,-82.7959,1043|Fern Knob,35.5279,-83.5478,1159|Raven Den,35.5282,-83.6525,1307|Busbee Mountain,35.5285,-82.4948,1064|Garren Mountain,35.5287,-82.3434,1022|' +
    'Jerry Bald,35.529,-83.4829,1553|Henry Knob,35.5293,-83.0417,1070|Butler Mountain,35.5312,-82.4684,1087|Cherry Knob,35.5315,-83.7208,1347|High Point,35.5321,-83.8684,1328|Pond Knob,35.5326,-83.7726,1270|' +
    'Mount Stand Watie,35.5338,-83.3339,1201|Ad Tate Knob,35.5346,-83.0105,1111|Round Mountain,35.5382,-82.2222,1053|Rocky Knob,35.5391,-82.2912,1060|Andrews Bald,35.5419,-83.4932,1800|Walker Bald,35.5424,-83.0716,1644|' +
    'Newton Bald,35.5441,-83.3589,1571|Trit Knob,35.5452,-83.0335,1090|De Armond Bald,35.5461,-83.7194,1552|Devils Tater Patch,35.5475,-83.7895,1454|Mount Clark,35.5475,-83.3246,1168|Fincher Mountain,35.5475,-82.9675,1081|' +
    'Buck Mountain,35.5477,-83.097,1527|Middle Top,35.548,-83.0637,1564|Mollies Butt,35.5488,-83.8104,1107|Buck Knob,35.55,-83.1392,1714|Blockhouse Mountain,35.55,-83.7108,1649|Little Bald,35.5502,-83.7836,1447|' +
    'Little Bald Knob,35.5516,-83.1196,1724|Whim Knob,35.5519,-83.1567,1680|Moody Top,35.553,-83.0836,1622|Suli Knob,35.5533,-83.5509,1514|Rattlesnake Knob,35.5544,-83.3946,1331|High Top,35.5547,-82.9912,1284|' +
    'Heintooga Bald,35.5556,-83.1814,1601|Devils Race Patch,35.5558,-83.705,1581|Dill Knob,35.5561,-82.3036,1151|Grassy Top,35.5578,-82.7756,1268|Cross Mountain,35.5597,-82.251,1049|Little Cedar Mountain,35.562,-82.4646,1059|' +
    'Mount Buckley,35.5623,-83.5062,2001|Kuwohi,35.5625,-83.4983,2027|Mount Squires,35.5628,-83.7414,1541|McCampbell Knob,35.5631,-83.7644,1358|Spence Field,35.5637,-83.7328,1509|Hemphill Bald,35.5639,-83.1038,1692|' +
    'Little Piney Top,35.5642,-82.8189,1034|Black Knob,35.5648,-82.3427,1299|Davis Top,35.5648,-82.9919,1225|Silers Bald,35.5659,-83.5656,1707|Big Chestnut Bald,35.5662,-83.6398,1505|Mount Love,35.5667,-83.4935,1953|' +
    'Nettle Creek Bald,35.5667,-83.3816,1581|Billie Top,35.567,-82.7664,1245|Pole Knob,35.5673,-83.7836,1331|Thunderhead Mountain,35.5684,-83.7064,1683|Chambers Mountain,35.5684,-82.9071,1371|High Windy,35.5698,-82.3372,1326|' +
    'Brier Knob,35.5704,-83.6796,1582|Mount Davis,35.5709,-83.6339,1532|Hemlock Knob,35.5718,-83.6226,1469|Little Sam Mountain,35.5718,-82.8773,1146|Jump Off,35.5729,-82.8948,1264|Flat Top,35.5734,-82.3849,1314|' +
    'High Hickory Knob,35.5734,-82.3952,1268|Turkey Flyup,35.5754,-83.3854,1558|Jesses High Top,35.5779,-82.3557,1331|High Top,35.5785,-82.3286,1284|The Pinnacle,35.579,-82.743,1215|Cold Spring Knob,35.5812,-83.6089,1595|' +
    'Cataloochee Balsam,35.5815,-83.1763,1812|Lakey Knob,35.5835,-82.3104,1156|Buck Cove Mountain,35.5843,-82.8532,1351|Purchase Knob,35.5846,-83.062,1550|Rocky Knob,35.5857,-82.9109,1163|Cold Water Knob,35.586,-83.7383,1219|' +
    'Becks Bald,35.5863,-83.2886,1535|Mount Collins,35.5865,-83.4726,1886|Rockyface Mountain,35.5888,-82.7811,1404|Mill Mountain,35.5891,-82.9284,1049|High Top,35.5896,-83.0451,1344|High Top,35.5896,-82.6737,1073|' +
    'Luther Knob,35.5907,-82.6905,1029|Ben Parton Lookout,35.5913,-83.5958,1501|Wines Top,35.5916,-82.8615,1325|Rocky Knob,35.593,-82.8422,1267|Cansadie Top,35.593,-82.9851,1067|Mary Gray Knob,35.5935,-82.8817,1191|' +
    'Potato Hill Bald,35.5946,-83.2092,1584|Miller Mountain,35.596,-82.6665,1029|Jones Mountain,35.5969,-82.7643,1238|Big Butt Mountain,35.5977,-82.7993,1452|Chiltoes Mountain,35.5986,-83.1859,1793|Goat Rock,35.5986,-82.8563,1350|' +
    'Evans Knob,35.5994,-82.2888,1084|Sugarland Mountain,35.6002,-83.4739,1736|Hayes Top,35.6008,-82.7063,1105|Deaver View Mountain,35.6011,-82.6517,1010|Huey Top,35.6022,-82.9902,1065|Hornet Tree Top,35.6027,-83.6947,1146|' +
    'Miami Mountain,35.6033,-82.2991,1023|Doubleside Knob,35.6039,-82.8203,1249|Dripping Spring Mountain,35.6106,-83.5999,1463|Seay Mountain,35.6106,-82.9984,1020|Shanty Mountain,35.6139,-83.1735,1721|Messer Mountain,35.6139,-82.9215,1049|' +
    'The Glades,35.6142,-82.846,1371|Mount Mingus,35.6178,-83.4592,1760|Goat Knob,35.6209,-82.9487,1015|Cades Cove Mountain,35.6217,-83.8032,1028|Scott Mountain,35.6245,-83.7757,1144|Four Brothers Knobs,35.6245,-82.3918,1098|' +
    'Blanket Mountain,35.6248,-83.612,1404|Mount Ambler,35.6251,-83.3929,1864|Chimney Tops,35.6262,-83.4794,1473|Rich Knob,35.6262,-82.5123,1076|Cerulean Knob,35.6287,-83.785,1121|Mount Kephart,35.6309,-83.3898,1893|' +
    'Cedar Cliff,35.6326,-82.3839,1164|Richland Mountain,35.6329,-83.3641,1741|Hyatt Bald,35.6329,-83.2329,1562|Little Pine Mountain,35.6334,-82.9799,1039|Anakeesta Knob,35.634,-83.4139,1822|Masa Knob,35.6346,-83.3775,1727|' +
    'Hazel Top,35.6346,-83.039,1377|Ferguson Mountain,35.636,-82.9572,1295|Meigs Mountain,35.6365,-83.6233,1224|Bartlett Mountain,35.6376,-82.4443,1018|Charlies Bunion,35.6379,-83.3679,1683|Peach Knob,35.6382,-82.4969,1158|' +
    'Peregrine Peak,35.6401,-83.4448,1631|Hall Top,35.6426,-83.0311,1251|Ledge Bald,35.6429,-83.2017,1582|Pinnacle Knob,35.6429,-82.7918,1264|Piney Mountain,35.6432,-83.0475,1249|Hanlon Mountain,35.6443,-82.7368,1000|' +
    'Burnt Mountain,35.6446,-83.5663,1019|Horseshoe Mountain,35.6452,-83.3874,1598|Canadian Top,35.6485,-83.1035,1255|Crabtree Bald,35.6496,-82.913,1611|Porters Mountain,35.6505,-83.3558,1700|Rock Knob,35.651,-82.4285,1199|' +
    'Balsam Point,35.653,-83.4729,1770|Cliff Top,35.6541,-83.4441,1997|High Top,35.6544,-83.4365,2008|West Point,35.6546,-83.453,1932|Rice Knob,35.656,-82.4896,1214|Pecks Corner,35.6566,-83.3088,1732|' +
    'Oakes Knob,35.6566,-82.9524,1326|Cooks Knob,35.6572,-83.1117,1329|Noland Mountain,35.6597,-83.0881,1204|Balsam High Top,35.6622,-83.1924,1740|Brushy Mountain,35.6622,-82.4251,1184|Bull Head,35.6625,-83.488,1308|' +
    'High Swan,35.6627,-82.4539,1308|Laurel Top,35.6647,-83.3411,1795|Cowpen Top,35.6683,-83.0568,1187|Indian Knob,35.6686,-83.1286,1561|Rocky Knob,35.6717,-82.4481,1434|Big Cataloochee Mountain,35.6719,-83.1759,1875|' +
    'Mount Sequoyah,35.6745,-83.2886,1827|Woolly Tops Mountain,35.677,-83.3394,1669|Middle Mountain,35.6775,-82.3005,1525|Sandymush Bald,35.6781,-82.8838,1571|Brushy Mountain,35.6781,-83.4303,1499|Chinquapin Knob,35.6792,-83.6078,1146|' +
    'Rich Knob,35.6795,-82.445,1502|Marks Knob,35.68,-83.2484,1878|Lane Pinnacle,35.6811,-82.4213,1587|Wolfden Knob,35.6814,-82.433,1516|Iron Mountain,35.6828,-82.2325,1093|Graybeard Mountain,35.6842,-82.295,1645|' +
    'Hebo Mountain,35.6845,-82.902,1361|Mount Chapman,35.6867,-83.271,1956|Lookout Rock,35.6881,-83.4341,1348|Mount Hardison,35.6884,-83.2494,1870|Little Sandymush Bald,35.6892,-82.8707,1478|Craggy Knob,35.6895,-82.3849,1701|' +
    'Courthouse Knob,35.6895,-82.457,1331|Mount Winnesoka,35.6917,-83.4458,1309|Scottish Mount,35.692,-83.0853,1307|Luftee Knob,35.6926,-83.2151,1893|Little Craggy Knob,35.6931,-82.3527,1498|Thermo Knob,35.694,-83.2257,1857|' +
    'Mount Yonaguska,35.6942,-83.2484,1880|Phils View,35.6948,-83.5845,1184|Billy Top,35.6954,-83.0098,1124|Tricorner Knob,35.6956,-83.2542,1876|Cove Mountain,35.6968,-83.6099,1242|Ray Knob,35.6968,-82.4714,1055|' +
    'Snooks Nose,35.6973,-82.2177,1145|Grassy Knob,35.6976,-83.0314,1006|Mount Harrison,35.6979,-83.5708,1071|Ed Top,35.7015,-82.9998,1263|Snowball Mountain,35.7018,-82.4069,1639|Mount Sterling,35.7023,-83.1224,1778|' +
    'Big Knob,35.7032,-82.8985,1355|Craggy Pinnacle,35.7035,-82.3774,1791|Longarm Mountain,35.7035,-83.0668,1130|Pinnacle,35.7043,-82.2754,1722|Laurel Knob,35.7048,-82.217,1312|Mount Guyot,35.7054,-83.2573,2017|' +
    'Craggy Dome,35.706,-82.3667,1847|Brushy Mountain,35.7079,-83.0846,1204|Hurricane Mountain,35.7104,-82.9748,1272|Haynes Knob,35.7129,-82.9648,1363|Hemphill Knob,35.7146,-82.5113,1075|Bald Knob,35.7149,-82.2761,1633|' +
    'Old Black,35.7152,-83.2553,1936|Pug Knob,35.716,-82.9106,1300|Bullhead Mountain,35.7166,-82.3575,1802|Green Knob,35.7205,-82.2239,1546|Little Snowball Mountain,35.7205,-82.4306,1434|Snag Mountain,35.721,-83.2989,1602|' +
    'Chestnut Knob,35.7213,-82.5065,1172|Alexander Knob,35.7221,-82.4385,1392|Doggett Knob,35.7221,-82.8247,1353|Ross Knob,35.7255,-83.1972,1545|Camel Hump Mountain,35.7258,-83.2171,1584|Big Fork Knob,35.7258,-82.3942,1365|' +
    'North Knob,35.7258,-82.4958,1238|Lovelace Knob,35.7263,-82.4508,1281|Snake Den Mountain,35.7269,-83.2412,1813|Mary Knob,35.728,-82.9078,1440|Brittain Mountain,35.728,-82.515,1138|Potato Knob,35.7297,-82.2909,1942|' +
    'Cosby Knob,35.7297,-83.1866,1582|Naked Place Mountain,35.7299,-82.948,1410|Mikes Knob,35.7299,-82.8247,1383|Icy Cliff Knob,35.731,-82.7852,1145|Raven Knob,35.7316,-82.4694,1106|Clingmans Peak,35.7349,-82.2861,1998|' +
    'Bald Knob,35.7369,-82.915,1409|Haw Knob,35.7369,-82.4495,1223|Blackstock Knob,35.738,-82.3183,1930|Cherry Mountain,35.7391,-82.285,1996|Frosty Knob,35.7419,-82.479,1291|Big Laurel Mountain,35.7428,-82.1971,1265|' +
    'Middle Mountain,35.7433,-82.4866,1263|Rough Mountain,35.7458,-83.1715,1532|Rough Knob,35.7467,-82.9233,1379|Walker Knob,35.7472,-82.3369,1670|Dick Knob,35.7478,-82.824,1345|Hallback,35.7489,-82.2754,1945|' +
    'Meadow Fork Mountain,35.7492,-82.913,1385|Ore Knob,35.7494,-82.9689,1301|Bruce Knob,35.7525,-82.4914,1071|Grassland Mountain,35.7539,-82.8052,1256|Cedar Knob,35.7553,-82.8635,1030|Wildcat Knob,35.7561,-82.446,1045|' +
    'Bill Cole Mountain,35.7561,-82.5147,1009|Carson Mountain,35.7609,-82.4467,1025|Granger Mountain,35.7645,-82.856,1139|Mount Mitchell,35.7648,-82.2651,2034|Rich Knob,35.7662,-82.8402,1300|Pinnacle Mountain,35.7673,-82.3846,1183|' +
    'Point Misery,35.7684,-82.3376,1742|Starret Knob,35.7712,-82.7911,1261|Harmon Den Mountain,35.7726,-83.0022,1191|Foxtown Mountain,35.7737,-82.8549,1118|Bills Knob,35.7737,-83.0651,1053|Little Butt,35.7756,-82.3437,1716|' +
    'Ingraham Mountain,35.7767,-82.4107,1126|Burt Mountain,35.7773,-82.423,1071|Big Tom,35.7776,-82.262,2020|Cedar Cliff Knob,35.7779,-82.3918,1263|Turkey Knob,35.779,-83.154,1106|Sheepwallow Knob,35.7792,-82.3846,1323|' +
    'Pigpen Knob,35.7798,-82.3774,1401|Duckett Top,35.7804,-82.8906,1073|Dixon Mountain,35.7812,-82.9178,1107|High Knob,35.7826,-82.3674,1455|Wildcat Top,35.7854,-83.0431,1285|Big Butt,35.7868,-82.3465,1815|' +
    'Balsam Cone,35.7896,-82.2558,2003|Snowbird Mountain,35.7896,-83.0523,1298|Flat Spring Knob,35.7921,-82.3424,1729|Piney Mountain,35.7943,-82.8951,1073|Max Patch Mountain,35.7965,-82.9572,1408|Cattail Peak,35.7987,-82.2558,2003|' +
    'Snaggy Point,35.8029,-82.8893,1020|Panther Knob,35.8035,-82.9003,1001|Bearwallow Knob,35.804,-82.2861,1549|Razor Mountain,35.8049,-82.4169,1166|Rag Mountain,35.8082,-83.0503,1115|Hap Mountain,35.8088,-82.8268,1234|' +
    'Carter Mountain,35.8096,-82.4639,1037|Roaring Fork Mountain,35.8102,-82.9298,1222|Moody Knob,35.8104,-82.4467,1094|Weedy Knob,35.8138,-82.2967,1514|Winter Star Mountain,35.8177,-82.249,1888|Campground Knob,35.8177,-82.4028,1370|' +
    'Coxcomb Mountain,35.818,-82.3736,1654|Laurel Mountain,35.8191,-82.9816,1323|Rich Mountain,35.8196,-82.9487,1322|Big Bull Mountain,35.8213,-83.0266,1053|Rocky Knob,35.8216,-82.3894,1475|Rector Butt,35.826,-82.8093,1088|' +
    'Panther Knob,35.8308,-82.3369,1227|Licklog Mountain,35.8333,-82.3561,1578|Cold Knob,35.8341,-82.4169,1199|Walnut Mountain,35.8366,-82.938,1309|Stack Rock,35.8394,-82.3695,1417|Burnt Mountain,35.8408,-82.2479,1898|' +
    'Bluff Mountain,35.8411,-82.9064,1427|Tennessee Bluff,35.8416,-82.916,1407|Ledford Mountain,35.8427,-82.3963,1174|Mill Knob,35.8447,-82.4062,1127|Sharptop,35.8452,-82.331,1455|Round Mountain,35.8494,-82.9586,1317|' +
    'Brushy Mountain,35.8508,-82.9459,1239|Moody Mountain,35.8511,-82.2826,1407|Celo Knob,35.8522,-82.2486,1926|High Knob,35.8555,-82.3499,1498|Hooker Knob,35.8591,-82.5456,1005|Stone Mountain,35.865,-83.1437,1099|' +
    'High Rock,35.8675,-82.6888,1079|Little Celo Mountain,35.8678,-82.217,1180|Buck Knob,35.8686,-82.5659,1116|Chestnut Mountain,35.87,-82.4224,1136|Rogers Mountain,35.8728,-82.3973,1131|Ephraim Knob,35.8728,-82.5532,1112|' +
    'Dan Knob,35.8772,-82.5892,1125|Bluerock Knob,35.8778,-82.2534,1480|Grapevine Knob,35.8783,-82.6098,1004|Austin Mountain,35.8797,-82.3564,1181|Bowlens Pyramid,35.8822,-82.2648,1496|Turkeypen Knob,35.8859,-82.7056,1061|' +
    'Big Knob,35.8872,-82.5569,1230|Grassy Knob,35.8881,-82.3863,1028|Beebranch Mountain,35.8886,-82.2994,1173|Sam Doane Mountain,35.8889,-82.4296,1157|Devils Den Mountain,35.8895,-82.6507,1106|High Knob,35.8897,-82.6816,1124|' +
    'Sodom Mountain,35.8903,-82.7313,1055|Frozen Knob,35.8906,-82.593,1216|Stony Knob,35.8909,-82.525,1185|The Pinnacle,35.8911,-83.3174,1025|Rocky Knob,35.8914,-82.4199,1202|Houston Knob,35.8934,-82.4062,1087|' +
    'Sheepstamp Knob,35.8942,-82.6668,1084|Brushy Mountain,35.895,-82.5387,1196|Gosnell Knob,35.895,-82.6359,1036|Zade Knob,35.8981,-82.6129,1129|Sally Mountain,35.9003,-82.4639,1116|English Mountain,35.9009,-83.2982,1107|' +
    'Wooded Mountain,35.902,-82.4989,1161|Butt Mountain,35.9064,-82.4845,1144|Devil Knob,35.9145,-82.5806,1136|Roland Knob,35.9256,-82.3338,1104|Reed Mountain,35.927,-82.5662,1210|Rich Mountain,35.9273,-82.8048,1117|' +
    'Anglin Knob,35.9315,-82.3231,1176|High Peak,35.932,-82.4697,1340|Rocky Knob,35.9323,-82.443,1180|Mitchell Knob,35.934,-82.628,1110|Lower Haw Knob,35.9351,-82.5157,1403|Phillips Knob,35.9381,-82.2967,1317|' +
    'Rocky Knob,35.9387,-82.3084,1239|Slickrock Knob,35.9409,-82.4213,1304|Higgins Knob,35.9426,-82.3763,1048|Rock Knob,35.9451,-82.6857,1054|Elk Wallow Knob,35.9476,-82.48,1454|Bald Knob,35.9476,-82.2359,1233|' +
    'Locust Rough Mountain,35.9498,-82.262,1333|Firescald Mountain,35.9509,-82.4618,1444|Richland Mountain,35.9515,-82.6253,1232|Snakeden Mountain,35.9523,-82.6139,1273|Locust Knob,35.9523,-82.6761,1075|Spring Mountain,35.9545,-82.787,1119|' +
    'Mine Knob,35.9562,-82.2376,1266|Upper Haw Knob,35.957,-82.4969,1489|Sampson Peak,35.9584,-82.443,1454|Thunderstruck Knob,35.959,-82.4224,1286|Pig Pen Bluff,35.9601,-82.2483,1336|Peter Cove Mountain,35.9604,-82.5768,1308|' +
    'Hack Knob,35.9609,-82.6266,1253|Cane Mountain,35.9623,-82.363,1181|Chestnut Mountain,35.9634,-82.2253,1175|Hicks Mountain,35.9648,-82.6647,1131|High Rock,35.9654,-82.5806,1364|Alum Knob,35.9737,-82.7269,1017|' +
    'High Peak,35.9754,-82.363,1290|Big Knob,35.977,-82.64,1283|Lick Rock,35.979,-82.6088,1394|Licklog Knob,35.9843,-82.7327,1028|Angelico Knob,35.9895,-82.7262,1039|Big Bald,35.9898,-82.4903,1678|' +
    'Sugarloaf Knob,35.9926,-82.615,1393|Julius Knob,36.0001,-82.329,1198|Highrock,36.0018,-82.5161,1243|Round Mountain,36.0029,-82.7296,1209|Little Bald,36.0079,-82.4608,1585|Grassy Knob,36.0087,-82.5216,1146|' +
    'Big Knob,36.0159,-82.6757,1151|Beech Mountain,36.0165,-82.4066,1082|Tilson Mountain,36.0181,-82.535,1006|High Rocks,36.0229,-82.4285,1310|Camp Creek Bald,36.0234,-82.7155,1471|Sugarloaf Mountain,36.0259,-82.4035,1165|' +
    'Chestnut Knob,36.0268,-82.3846,1056|Flint Mountain,36.0315,-82.5909,1325|Little Firescald Knob,36.0326,-82.7018,1378|Locust Knob,36.0334,-82.2023,1251|Big Firescald Knob,36.039,-82.6884,1381|Green Ridge Knob,36.0451,-82.6218,1474|' +
    'Flattop,36.0487,-82.4079,1437|Bald Mountain,36.0531,-82.6689,1328|Andrew Johnson Mountain,36.057,-82.6596,1330|Gravel Knob,36.0615,-82.6273,1478|No Business Knob,36.0648,-82.443,1267|Big Butt,36.0659,-82.6328,1467|' +
    'Round Knob,36.0673,-82.6843,1005|Bad Knob,36.0709,-82.24,1118|Frozen Knob,36.0753,-82.5587,1341|Wilson Knob,36.0784,-82.5768,1396|Temple Hill,36.08,-82.4608,1130|Devils Nest,36.0828,-82.2521,1287|' +
    'Chestnut Knob,36.097,-82.5199,1208|Sampson Mountain,36.1003,-82.5786,1107|Shepherd Knob,36.1039,-82.2194,1250|Valhalla Dome,36.1058,-82.2926,1238|Buffalo Mountain,36.1103,-84.3364,1029|Elkwallow Knob,36.1106,-82.2545,1323|' +
    'Beauty Spot,36.1169,-82.3324,1354|Grassy Knob,36.1194,-82.2208,1284|Loggy Knob,36.1222,-82.2486,1293|Little Bald Knob,36.1311,-82.2452,1359|Unaka Mountain,36.1339,-82.2967,1580').split('|').map(function(s){ var p = s.split(','); return [p[0], +p[1], +p[2], +p[3]]; });
  // The dates the three seasons stand for (UTC midnight) and their clock offset.
  var SEASONS = {
    winter: {t: Date.UTC(2027, 11, 21), o: -5, when: 'In late December'},
    spring: {t: Date.UTC(2027, 2, 20), o: -4, when: 'In late March and late September'},
    summer: {t: Date.UTC(2027, 5, 21), o: -4, when: 'In late June'}
  };

  // ---------- Rules ----------
  // '' (no mountain or long range view stated), 'winter' or 'yes'.
  function states(view){
    var v = String(view || '').toLowerCase();
    if(!/mountain|long range/.test(v)) return '';
    return /winter/.test(v) && !/year round/.test(v) ? 'winter' : 'yes';
  }
  // The middle of a set of times when they agree, else null (also when any is missing).
  function agree(list){
    var a = list.filter(function(m){ return m != null; }).sort(function(x, y){ return x - y; });
    if(!a.length || a.length < list.length || a[a.length - 1] - a[0] > 30) return null;
    return Math.round(a[a.length >> 1] / 15) * 15;
  }
  function clock(m){
    var h = Math.floor(m / 60), n = Math.round(m % 60);
    return ((h + 11) % 12 + 1) + ':' + (n < 10 ? '0' : '') + n + (h < 12 ? ' am' : ' pm');
  }

  // ---------- Sun (NOAA formulas; within 0.05 degrees) ----------
  function sunAt(lat, lon, season, min){
    var s = SEASONS[season], T = ((s.t + (min - s.o * 60) * 6e4) / 864e5 + 2440587.5 - 2451545) / 36525;
    var L = (280.46646 + 36000.76983 * T) % 360, M = (357.52911 + 35999.05029 * T) * RAD, e = 23.4393 * RAD;
    var la = (L + 1.914602 * Math.sin(M) + 0.019993 * Math.sin(2 * M)) * RAD;
    var dec = Math.asin(Math.sin(e) * Math.sin(la)), y = Math.pow(Math.tan(e / 2), 2), L0 = L * RAD, c = 0.016709;
    var eq = 4 / RAD * (y * Math.sin(2 * L0) - 2 * c * Math.sin(M) + 4 * c * y * Math.sin(M) * Math.cos(2 * L0));
    var h = ((min - s.o * 60 + eq + 4 * lon) / 4 - 180) * RAD, f = lat * RAD;
    var el = Math.asin(Math.sin(f) * Math.sin(dec) + Math.cos(f) * Math.cos(dec) * Math.cos(h));
    var az = Math.atan2(Math.sin(h), Math.cos(h) * Math.sin(f) - Math.tan(dec) * Math.cos(f));
    return {el: el / RAD + (el > -0.02 ? 0.45 : 0), az: (az / RAD + 540) % 360};
  }
  function at(hor, az){
    var x = ((az % 360) + 360) % 360 * hor.length / 360, i = Math.floor(x) % hor.length, f = x - Math.floor(x);
    return hor[i] * (1 - f) + hor[(i + 1) % hor.length] * f;
  }
  // First and last minute of the day the sun is above this horizon.
  function sunDay(lat, lon, season, hor){
    var up = null, down = null;
    for(var m = 300; m < 1290; m++){
      var p = sunAt(lat, lon, season, m);
      if(p.el > -1 && p.el > at(hor, p.az)){ if(up === null) up = m; down = m; }
    }
    return {up: up, down: down};
  }

  // ---------- Land ----------
  function go(lat, lon, az, d){
    var q = d / R, p = lat * RAD, b = az * RAD;
    var a = Math.asin(Math.sin(p) * Math.cos(q) + Math.cos(p) * Math.sin(q) * Math.cos(b));
    return [a / RAD, lon + Math.atan2(Math.sin(b) * Math.sin(q) * Math.cos(p), Math.cos(q) - Math.sin(p) * Math.sin(a)) / RAD];
  }
  function px(z, lat, lon){
    var n = 256 * Math.pow(2, z), s = Math.sin(lat * RAD);
    return [(lon + 180) / 360 * n - 0.5, (0.5 - Math.log((1 + s) / (1 - s)) / (4 * Math.PI)) * n - 0.5];
  }
  // Every tile the samples touch, with a small margin for the points around the pin.
  function need(lat, lon){
    var out = {};
    LOD.forEach(function(l){
      var z = l[0], r = l[1] + 150, a = px(z, go(lat, lon, 0, r)[0], go(lat, lon, 270, r)[1]), b = px(z, go(lat, lon, 180, r)[0], go(lat, lon, 90, r)[1]);
      var c = px(z, lat, lon), cut = (b[0] - a[0]) / 2 + 2;
      for(var x = Math.floor(a[0] / 256); x <= Math.floor((b[0] + 1) / 256); x++) for(var y = Math.floor(a[1] / 256); y <= Math.floor((b[1] + 1) / 256); y++){
        var dx = Math.max(x * 256 - c[0], 0, c[0] - x * 256 - 256), dy = Math.max(y * 256 - c[1], 0, c[1] - y * 256 - 256);
        if(dx * dx + dy * dy <= cut * cut) out[z + '/' + x + '/' + y] = 1; // skip corners outside the circle
      }
    });
    return Object.keys(out);
  }
  var last = {}; // the tile read last: nearly every sample is in the same one
  function height(tiles, z, lat, lon){
    var p = px(z, lat, lon), x = Math.floor(p[0]), y = Math.floor(p[1]), fx = p[0] - x, fy = p[1] - y;
    function g(i, j){
      var a = i >> 8, b = j >> 8;
      if(last.x !== a || last.y !== b || last.z !== z || last.s !== tiles) last = {x: a, y: b, z: z, s: tiles, t: tiles[z + '/' + a + '/' + b]};
      return last.t ? last.t[(j & 255) * 256 + (i & 255)] : NaN;
    }
    return (g(x, y) * (1 - fx) + g(x + 1, y) * fx) * (1 - fy) + (g(x, y + 1) * (1 - fx) + g(x + 1, y + 1) * fx) * fy;
  }
  function breathe(){ return new Promise(function(r){ setTimeout(r, 0); }); }
  // Angle of the highest land in each direction, by distance band. Works in short
  // pieces so scrolling stays smooth on a phone.
  async function scan(tiles, lat, lon, n){
    var e0 = height(tiles, LOD[0][0], lat, lon), L = BANDS.map(function(){ return new Float32Array(n).fill(-9); }), whole = true;
    for(var i = 0; i < n; i++){
      if(i % 15 === 14) await breathe();
      var d = NEAR, l = 0, b = 0;
      while(d < LOD[2][1]){
        while(d > LOD[l][1]) l++;
        while(d > BANDS[b]) b++;
        var q = go(lat, lon, i * 360 / n, d), v = Math.atan2(height(tiles, LOD[l][0], q[0], q[1]) - e0 - EYE - d * d / BEND, d) / RAD;
        if(v !== v) whole = false; // a tile is missing
        if(v > L[b][i]) L[b][i] = v;
        d *= 1.018;
      }
    }
    var hor = new Float32Array(n);
    for(i = 0; i < n; i++) hor[i] = Math.max.apply(null, L.map(function(a){ return a[i]; }));
    return {lat: lat, lon: lon, elev: e0, layers: L, hor: hor, whole: whole};
  }
  // Directions where a ridge 4 km or more away stands above everything nearer
  // (bands 0 and 1 are the land within 4 km).
  function open(s){
    var n = s.hor.length, far = [], best = 0, run = 0;
    for(var i = 0; i < n; i++){
      var nr = Math.max(s.layers[0][i], s.layers[1][i]), fr = Math.max(s.layers[2][i], s.layers[3][i], s.layers[4][i], s.layers[5][i]);
      far.push(fr > nr);
    }
    for(i = 0; i < 2 * n; i++){ run = far[i % n] ? run + 1 : 0; if(run > best) best = Math.min(run, n); }
    return {far: far, widest: best * 360 / n};
  }
  function peaks(s){
    var out = [];
    PEAKS.forEach(function(p){
      var la = s.lat * RAD, lb = p[1] * RAD, dl = (p[2] - s.lon) * RAD;
      var h = Math.pow(Math.sin((lb - la) / 2), 2) + Math.cos(la) * Math.cos(lb) * Math.pow(Math.sin(dl / 2), 2), d = 2 * R * Math.asin(Math.sqrt(h));
      if(d < 1500 || d > 63000) return;
      var az = (Math.atan2(Math.sin(dl) * Math.cos(lb), Math.cos(la) * Math.sin(lb) - Math.sin(la) * Math.cos(lb) * Math.cos(dl)) / RAD + 360) % 360;
      var el = Math.atan2(p[3] - s.elev - EYE - d * d / BEND, d) / RAD, hid = -9;
      s.layers.forEach(function(L, b){ if(BANDS[b] < d * 0.97) hid = Math.max(hid, at(L, az)); });
      // The coarse far tiles round a sharp top off, so look a degree to each side.
      var top = Math.max(at(s.hor, az - 1), at(s.hor, az - 0.5), at(s.hor, az), at(s.hor, az + 0.5), at(s.hor, az + 1));
      if(el > hid + 0.03 && el > at(s.hor, az) - 0.3 && el < top + 0.35) out.push({name: p[0], az: az, el: el, ft: Math.round(p[3] * 3.28084), mi: Math.round(d / 1609.34)});
    });
    // The one that stands tallest in the view comes first.
    return out.sort(function(a, b){ return (b.el + b.ft / 4000) - (a.el + a.ft / 4000); });
  }
  // Everything the block needs, or null when the land is not open to far ridges.
  async function build(tiles, lat, lon){
    var main = await scan(tiles, lat, lon, N), all = [main];
    for(var a = 0; a < 360; a += 90){ var q = go(lat, lon, a, 80); all.push(await scan(tiles, q[0], q[1], 180)); }
    last = {};
    if(!(main.elev > 100 && main.elev < 2200) || !all.every(function(s){ return s.whole; })) return null;
    if(all.filter(function(s){ return open(s).widest >= 30; }).length < 4) return null;
    var sun = {};
    Object.keys(SEASONS).forEach(function(k){
      var d = all.map(function(s){ return sunDay(s.lat, s.lon, k, s.hor); });
      sun[k] = {up: agree(d.map(function(x){ return x.up; })), down: agree(d.map(function(x){ return x.down; })), raw: d[0]};
    });
    main.sun = sun; main.peaks = peaks(main);
    // Face the middle of the widest stretch of far ridges, leaning to sunset.
    var far = open(main).far, top = -1, face = 270;
    for(var c = 0; c < 360; c += 5){
      var v = 0;
      for(var t = -40; t <= 40; t += 2) if(far[((c + t + 360) % 360) * 2]) v++;
      if(Math.abs((c - 265 + 540) % 360 - 180) < 30) v += 8;
      if(v > top){ top = v; face = c; }
    }
    main.face = face;
    return main;
  }
  function say(s, k){
    var d = s.sun[k], w = SEASONS[k].when;
    if(d.up != null && d.down != null) return w + ', the sun clears the ridges around ' + clock(d.up) + ' and drops behind them around ' + clock(d.down) + '.';
    if(d.up != null) return w + ', the sun clears the ridges around ' + clock(d.up) + '. Sunset depends on the exact spot on the property.';
    if(d.down != null) return w + ', the sun drops behind the ridges around ' + clock(d.down) + '. Sunrise depends on the exact spot on the property.';
    return w + ', sun times depend on the exact spot on the property, so none are given here.';
  }

  // ---------- Loading ----------
  function tile(key, sig){
    return fetch(TILES + key + '.png', {signal: sig}).then(function(r){ if(!r.ok) throw new Error('tile ' + r.status); return r.blob(); })
      .then(function(b){ return createImageBitmap(b, {colorSpaceConversion: 'none', premultiplyAlpha: 'none'}); })
      .then(function(im){
        var c = document.createElement('canvas'); c.width = c.height = 256;
        var x = c.getContext('2d', {willReadFrequently: true}); x.drawImage(im, 0, 0); im.close();
        var d = x.getImageData(0, 0, 256, 256).data, out = new Float32Array(65536), bad = 0;
        for(var i = 0; i < 65536; i++){
          out[i] = d[i * 4] * 256 + d[i * 4 + 1] + d[i * 4 + 2] / 256 - 32768;
          // The tiles hold a rare bad pixel: use its neighbour. Many mean a browser
          // that scrambles canvas reads: show nothing.
          if(out[i] < -100 || out[i] > 2100){ if(++bad > 400) throw new Error('elevation out of range'); out[i] = i ? out[i - 1] : 0; }
        }
        return out;
      });
  }
  function load(lat, lon, sig){
    var keys = need(lat, lon), t = {};
    return Promise.all(keys.map(function(k){ return tile(k, sig).then(function(a){ t[k] = a; }); })).then(function(){ return t; });
  }

  // ---------- Drawing ----------
  // Sun height -> sky top, sky low, far ridge, near ridge.
  var PAL = [[-9, [9, 14, 26], [24, 34, 56], [34, 44, 66], [8, 13, 15]], [-3, [38, 48, 86], [188, 112, 116], [112, 82, 102], [14, 21, 25]],
    [2, [96, 122, 160], [246, 184, 138], [192, 136, 126], [24, 35, 34]], [10, [116, 158, 192], [238, 212, 184], [178, 178, 180], [32, 52, 45]],
    [28, [92, 146, 192], [204, 222, 228], [164, 186, 198], [36, 66, 50]]];
  function mix(a, b, t){ return a.map(function(v, i){ return v + (b[i] - v) * Math.min(1, Math.max(0, t)); }); }
  function rgb(a){ return 'rgb(' + a.map(Math.round).join(',') + ')'; }
  function pal(e){
    for(var i = 1; i < PAL.length; i++) if(e < PAL[i][0]){
      var t = (e - PAL[i - 1][0]) / (PAL[i][0] - PAL[i - 1][0]);
      return [1, 2, 3, 4].map(function(k){ return mix(PAL[i - 1][k], PAL[i][k], t); });
    }
    return PAL[PAL.length - 1].slice(1);
  }

  // el: #lvSky, hidden, its markup in overlays.js. Resolves true once drawn, false
  // when this listing should show nothing. The strip is one wide canvas in a native
  // scroller, so turning is ordinary scrolling.
  function mount(el, o){
    var ctl = new AbortController(), gone = false, ro = null;
    var api = {destroy: function(){ gone = true; ctl.abort(); if(ro) ro.disconnect(); var c = el.querySelector('canvas'); c.width = c.height = 0; el.hidden = true; }};
    api.ready = load(o.lat, o.lng, ctl.signal).then(function(t){
      return gone ? null : build(t, o.lat, o.lng);
    }).then(function(s){
      if(!s || gone) return false;
      var box = el.querySelector('.lv-sky-scroll'), cv = el.querySelector('canvas'), x = cv.getContext('2d');
      var rng = el.querySelector('input'), out = el.querySelector('output'), txt = el.querySelector('.lv-sky-say');
      var W = 0, H = 0, VW = 0, k = 8, fov = 70, season = 'spring', min = 720, left = 0, ask = 0;
      function X(a){ return ((a - left) % 360 + 360) % 360 * k; }
      function start(){
        var d = s.sun[season].raw, west = s.face > 180;
        min = west ? (d.down || 1080) - 25 : (d.up || 480) + 25;
        min = Math.round(min / 5) * 5; rng.value = min; txt.textContent = say(s, season);
      }
      function draw(){
        ask = 0;
        var p = sunAt(s.lat, s.lon, season, min), c = pal(p.el), hi = Math.max.apply(null, s.hor);
        var v = Math.min(k * 1.9, H * 0.42 / (hi + 1)), base = H * 0.76, i, a, px0;
        function Y(e){ return base - e * v; }
        var g = x.createLinearGradient(0, 0, 0, base); g.addColorStop(0, rgb(c[0])); g.addColorStop(1, rgb(c[1]));
        x.fillStyle = g; x.fillRect(0, 0, W, H);
        if(p.el > -2){
          px0 = X(p.az); var py = Math.max(Y(p.el), 22), r = H * 0.6;
          [px0, px0 - 360 * k, px0 + 360 * k].forEach(function(q){
            if(q < -r || q > W + r) return;
            var s1 = x.createRadialGradient(q, py, 0, q, py, r);
            s1.addColorStop(0, 'rgba(255,240,208,.9)'); s1.addColorStop(0.07, 'rgba(255,226,176,.5)'); s1.addColorStop(1, 'rgba(255,214,160,0)');
            x.fillStyle = s1; x.fillRect(q - r, 0, 2 * r, H);
            x.fillStyle = '#FFF9EC'; x.beginPath(); x.arc(q, py, 9, 0, 7); x.fill();
          });
        }
        for(var b = 5; b >= 0; b--){
          var tone = mix(c[3], c[2], [0, 0.2, 0.4, 0.6, 0.8, 1][b]);
          x.beginPath(); x.moveTo(0, H);
          for(i = 0; i <= W + 2; i += 2) x.lineTo(i, Y(at(s.layers[b], left + i / k)));
          x.lineTo(W, H); x.fillStyle = rgb(tone); x.fill();
        }
        // Named peaks in one row. The tallest on the skyline get a label first; a
        // name with no room is left out.
        x.textAlign = 'left'; var used = [], by = Math.max(10, Math.min(Y(hi) - 66, H * 0.3));
        s.peaks.forEach(function(q){
          var qx = X(q.az), n2 = q.ft.toLocaleString('en-US') + ' ft, ' + q.mi + ' mi';
          x.font = '500 13px Jost, sans-serif'; var w = x.measureText(q.name).width;
          x.font = '400 12px Jost, sans-serif'; w = Math.max(w, x.measureText(n2).width) + 18;
          var bx = Math.min(Math.max(qx - w / 2, 4), W - w - 4);
          if(used.some(function(u){ return bx < u[1] + 14 && bx + w > u[0] - 14; })) return;
          used.push([bx, bx + w]);
          x.strokeStyle = 'rgba(255,255,255,.75)'; x.lineWidth = 1; x.beginPath(); x.moveTo(qx, by + 38); x.lineTo(qx, Y(q.el)); x.stroke();
          x.fillStyle = '#121410'; x.beginPath(); if(x.roundRect) x.roundRect(bx, by, w, 38, 8); else x.rect(bx, by, w, 38); x.fill();
          x.fillStyle = '#EEEBE0'; x.font = '500 13px Jost, sans-serif'; x.fillText(q.name, bx + 9, by + 16);
          x.font = '400 12px Jost, sans-serif'; x.fillText(n2, bx + 9, by + 31);
        });
        x.textAlign = 'center'; x.fillStyle = '#fff'; x.font = '500 13px Jost, sans-serif';
        ['North', 'Northeast', 'East', 'Southeast', 'South', 'Southwest', 'West', 'Northwest'].forEach(function(n, j){ a = X(j * 45); if(a > 34 && a < W - 34) x.fillText(n, a, H - 12); });
        out.textContent = clock(min); rng.setAttribute('aria-valuetext', clock(min));
        cv.setAttribute('aria-label', 'Drawing of the ridgeline around this property' + (s.peaks.length ? ', with ' + s.peaks.slice(0, 6).map(function(q){ return q.name; }).join(', ') : ''));
      }
      function later(){ if(!ask) ask = requestAnimationFrame(draw); }
      function size(){
        var w = box.clientWidth, h = box.clientHeight;
        if(!w || (w === VW && h === H)) return;
        // First look: face the view, turned just enough to have the sun in the frame.
        var aim = (sunAt(s.lat, s.lon, season, min).az - s.face + 540) % 360 - 180, lim = Math.min(110, Math.max(56, w / 9)) * 0.28;
        var mid = VW ? (box.scrollLeft + VW / 2) / k : 180 + (Math.abs(aim) < lim + 40 ? Math.sign(aim) * Math.max(0, Math.abs(aim) - lim) : 0);
        VW = w; H = h; fov = Math.min(110, Math.max(56, w / 9)); k = w / fov; W = Math.round(360 * k); left = s.face - 180;
        var d = Math.min(2, root.devicePixelRatio || 1, 8000 / W);
        cv.style.width = W + 'px'; cv.width = Math.round(W * d); cv.height = Math.round(H * d); x.setTransform(d, 0, 0, d, 0, 0);
        draw(); box.scrollLeft = mid * k - w / 2; ends();
      }
      var prev = el.querySelector('[data-sky="-1"]'), next = el.querySelector('[data-sky="1"]');
      function ends(){ prev.disabled = box.scrollLeft < 2; next.disabled = box.scrollLeft > W - VW - 2; }
      el.onclick = function(e){
        var b = e.target.closest('[data-sky],[data-season]'); if(!b) return;
        var kbd = e.detail === 0;
        if(b.hasAttribute('data-sky')){ box.scrollBy({left: +b.getAttribute('data-sky') * VW * 0.6, behavior: kbd || o.reduced() ? 'auto' : 'smooth'}); return; }
        season = b.getAttribute('data-season'); var was = min;
        el.querySelectorAll('[data-season]').forEach(function(q){ q.setAttribute('aria-pressed', q === b ? 'true' : 'false'); });
        o.indicator(b.parentNode, b, kbd); txt.textContent = say(s, season); min = was; later();
      };
      box.onscroll = ends;
      rng.oninput = function(){ min = +rng.value; later(); };
      el.querySelectorAll('[data-season]').forEach(function(q){ q.setAttribute('aria-pressed', q.getAttribute('data-season') === season ? 'true' : 'false'); });
      start();
      el.hidden = false; size();
      o.indicator(el.querySelector('.seg'), el.querySelector('[data-season="' + season + '"]'), true);
      if(root.ResizeObserver){ ro = new ResizeObserver(size); ro.observe(box); }
      return true;
    }).catch(function(e){ if(!gone && e && e.name !== 'AbortError') console.warn('[skyline]', e.message || e); return false; });
    return api;
  }

  root.SunView = {states: states, mount: mount, _: {agree: agree, clock: clock, sunAt: sunAt, sunDay: sunDay, need: need, build: build, scan: scan, open: open, say: say, px: px, SEASONS: SEASONS, PEAKS: PEAKS, LOD: LOD, BANDS: BANDS}};
})(typeof window !== 'undefined' ? window : globalThis);
