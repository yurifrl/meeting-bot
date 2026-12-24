// Development TURN relay restricted to a single host.
package main

import (
	"github.com/pion/turn/v4"
	"log"
	"net"
	"os"
	"os/signal"
)

func main() {
	pass := os.Getenv("FOLIO_RELAY")
	if pass == "" {
		log.Fatal("FOLIO_RELAY required")
	}
	ln, err := net.Listen("tcp4", "127.0.0.1:4790")
	if err != nil {
		log.Fatal(err)
	}
	ip := net.ParseIP("127.0.0.1")
	srv, err := turn.NewServer(turn.ServerConfig{
		Realm: "folio",
		AuthHandler: func(user, realm string, addr net.Addr) ([]byte, bool) {
			return turn.GenerateAuthKey(user, realm, pass), user == "call" && realm == "folio"
		},
		ListenerConfigs: []turn.ListenerConfig{{
			Listener:              ln,
			RelayAddressGenerator: &turn.RelayAddressGeneratorStatic{RelayAddress: ip, Address: "127.0.0.1"},
			PermissionHandler:     func(_ net.Addr, peer net.IP) bool { return ip.Equal(peer) },
		}},
	})
	if err != nil {
		log.Fatal(err)
	}
	defer srv.Close()
	ch := make(chan os.Signal, 1)
	signal.Notify(ch, os.Interrupt)
	<-ch
}
